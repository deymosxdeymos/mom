import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { basename, join } from "path";
import * as log from "./log.js";
import type { Attachment, ChannelStore } from "./store.js";

// ============================================================================
// Types
// ============================================================================

export interface TelegramEvent {
	type: "mention" | "dm";
	channel: string;
	ts: string;
	user: string;
	text: string;
	files?: Array<{ name?: string; url_private_download?: string; url_private?: string }>;
	/** Processed attachments with local paths (populated after logUserMessage) */
	attachments?: Attachment[];
}

export interface TelegramChatUser {
	id: string;
	userName: string;
	displayName: string;
}

export interface TelegramChannel {
	id: string;
	name: string;
}

// Types used by agent.ts
export interface ChannelInfo {
	id: string;
	name: string;
}

export interface UserInfo {
	id: string;
	userName: string;
	displayName: string;
}

export interface TelegramContext {
	message: {
		text: string;
		rawText: string;
		user: string;
		userName?: string;
		channel: string;
		ts: string;
		attachments: Array<{ local: string }>;
	};
	channelName?: string;
	channels: ChannelInfo[];
	users: UserInfo[];
	respond: (text: string, shouldLog?: boolean) => Promise<void>;
	replaceMessage: (text: string) => Promise<void>;
	respondInThread: (text: string) => Promise<void>;
	setTyping: (isTyping: boolean) => Promise<void>;
	uploadFile: (filePath: string, title?: string) => Promise<void>;
	setWorking: (working: boolean) => Promise<void>;
	deleteMessage: () => Promise<void>;
}

export interface MomHandler {
	/**
	 * Check if channel is currently running (SYNC)
	 */
	isRunning(channelId: string): boolean;

	/**
	 * Handle an event that triggers mom (ASYNC)
	 * Called only when isRunning() returned false for user messages.
	 * Events always queue and pass isEvent=true.
	 */
	handleEvent(event: TelegramEvent, bot: TelegramBot, isEvent?: boolean): Promise<void>;

	/**
	 * Handle stop command (ASYNC)
	 * Called when user says "stop" while mom is running
	 */
	handleStop(channelId: string, bot: TelegramBot): Promise<void>;
}

interface TelegramApiResponse<T> {
	ok: boolean;
	result?: T;
	description?: string;
	error_code?: number;
	parameters?: {
		retry_after?: number;
	};
}

class TelegramApiError extends Error {
	status?: number;
	retryAfterMs?: number;

	constructor(message: string, status?: number, retryAfterMs?: number) {
		super(message);
		this.name = "TelegramApiError";
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

interface TelegramUser {
	id: number;
	is_bot?: boolean;
	username?: string;
	first_name?: string;
	last_name?: string;
}

interface TelegramChat {
	id: number;
	type: "private" | "group" | "supergroup" | "channel";
	title?: string;
	username?: string;
	first_name?: string;
	last_name?: string;
}

interface TelegramMessageEntity {
	offset: number;
	length: number;
	type: string;
	user?: TelegramUser;
}

interface TelegramFile {
	file_id: string;
	file_path?: string;
	file_name?: string;
}

interface TelegramPhotoSize {
	file_id: string;
	file_size?: number;
}

interface TelegramMessage {
	message_id: number;
	date: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	entities?: TelegramMessageEntity[];
	caption_entities?: TelegramMessageEntity[];
	reply_to_message?: TelegramMessage;
	document?: TelegramFile;
	photo?: TelegramPhotoSize[];
	video?: TelegramFile;
	audio?: TelegramFile;
	voice?: TelegramFile;
	animation?: TelegramFile;
}

interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
}

interface EditWaiter {
	resolve: () => void;
	reject: (error: unknown) => void;
}

interface PendingEdit {
	channel: string;
	ts: string;
	text: string;
	waiters: EditWaiter[];
	timer?: ReturnType<typeof setTimeout>;
}

// ============================================================================
// Per-channel queue for sequential processing
// ============================================================================

type QueuedWork = () => Promise<void>;

class ChannelQueue {
	private queue: QueuedWork[] = [];
	private processing = false;

	enqueue(work: QueuedWork): void {
		this.queue.push(work);
		this.processNext();
	}

	size(): number {
		return this.queue.length;
	}

	private async processNext(): Promise<void> {
		if (this.processing || this.queue.length === 0) return;
		this.processing = true;
		const work = this.queue.shift()!;
		try {
			await work();
		} catch (err) {
			log.logWarning("Queue error", err instanceof Error ? err.message : String(err));
		}
		this.processing = false;
		this.processNext();
	}
}

// ============================================================================
// Telegram bot transport
// ============================================================================

type TriggerMode = "mentions" | "all";

export class TelegramBot {
	private handler: MomHandler;
	private workingDir: string;
	private store: ChannelStore;
	private botToken: string;
	private apiBase: string;
	private fileApiBase: string;
	private botUserId: string | null = null;
	private botUserName: string | null = null;

	private users = new Map<string, TelegramChatUser>();
	private channels = new Map<string, TelegramChannel>();
	private queues = new Map<string, ChannelQueue>();

	private updateOffset = 0;
	private polling = false;
	private triggerMode: TriggerMode;
	private replayPending: boolean;
	private writeChain: Promise<void> = Promise.resolve();
	private pendingEdits = new Map<string, PendingEdit>();
	private processingEditKeys = new Set<string>();
	private lastEditText = new Map<string, string>();
	private lastEditAt = new Map<string, number>();
	private readonly editCoalesceMs = 350;
	private readonly editMinIntervalMs = 700;

	constructor(
		handler: MomHandler,
		config: {
			botToken: string;
			workingDir: string;
			store: ChannelStore;
			triggerMode?: TriggerMode;
			replayPending?: boolean;
		},
	) {
		this.handler = handler;
		this.workingDir = config.workingDir;
		this.store = config.store;
		this.botToken = config.botToken;
		this.apiBase = `https://api.telegram.org/bot${this.botToken}`;
		this.fileApiBase = `https://api.telegram.org/file/bot${this.botToken}`;
		this.triggerMode = config.triggerMode ?? "mentions";
		this.replayPending = config.replayPending ?? false;
	}

	// ==========================================================================
	// Public API
	// ==========================================================================

	async start(): Promise<void> {
		const me = await this.apiCall<TelegramUser>("getMe");
		this.botUserId = String(me.id);
		this.botUserName = me.username || null;

		if (this.replayPending) {
			log.logInfo("Replay mode enabled: processing pending Telegram updates");
		} else {
			await this.drainPendingUpdates();
		}

		this.polling = true;
		void this.pollLoop();

		log.logInfo(`Connected as @${this.botUserName || "bot"}`);
		log.logInfo(`Trigger mode: ${this.triggerMode}`);
		log.logConnected();
	}

	getUser(userId: string): TelegramChatUser | undefined {
		return this.users.get(userId);
	}

	getChannel(channelId: string): TelegramChannel | undefined {
		return this.channels.get(channelId);
	}

	getAllUsers(): TelegramChatUser[] {
		return Array.from(this.users.values());
	}

	getAllChannels(): TelegramChannel[] {
		return Array.from(this.channels.values());
	}

	async postMessage(channel: string, text: string): Promise<string> {
		const result = await this.enqueueWrite(() =>
			this.apiCall<TelegramMessage>("sendMessage", {
				chat_id: this.toChatId(channel),
				text,
			}),
		);
		const ts = String(result.message_id);
		const key = this.editKey(channel, ts);
		this.lastEditText.set(key, text);
		this.lastEditAt.set(key, Date.now());
		return ts;
	}

	async updateMessage(channel: string, ts: string, text: string): Promise<void> {
		return this.enqueueEdit(channel, ts, text);
	}

	async deleteMessage(channel: string, ts: string): Promise<void> {
		const key = this.editKey(channel, ts);
		this.resolveAndClearPendingEdit(key);
		this.lastEditText.delete(key);
		this.lastEditAt.delete(key);
		await this.enqueueWrite(() =>
			this.apiCall("deleteMessage", {
				chat_id: this.toChatId(channel),
				message_id: Number(ts),
			}),
		);
	}

	async postInThread(channel: string, threadTs: string, text: string): Promise<string> {
		const result = await this.enqueueWrite(() =>
			this.apiCall<TelegramMessage>("sendMessage", {
				chat_id: this.toChatId(channel),
				reply_to_message_id: Number(threadTs),
				text,
			}),
		);
		return String(result.message_id);
	}

	async uploadFile(channel: string, filePath: string, title?: string): Promise<void> {
		const fileName = title || basename(filePath);
		const fileContent = readFileSync(filePath);

		const form = new FormData();
		form.append("chat_id", String(this.toChatId(channel)));
		form.append("document", new Blob([fileContent]), fileName);
		if (title) {
			form.append("caption", title);
		}

		await this.enqueueWrite(() => this.apiCallForm("sendDocument", form));
	}

	/**
	 * Log a message to log.jsonl (SYNC)
	 * This is the ONLY place messages are written to log.jsonl
	 */
	logToFile(channel: string, entry: object): void {
		const dir = join(this.workingDir, channel);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(entry)}\n`);
	}

	/**
	 * Log a bot response to log.jsonl
	 */
	logBotResponse(channel: string, text: string, ts: string): void {
		this.logToFile(channel, {
			date: new Date().toISOString(),
			ts,
			user: "bot",
			text,
			attachments: [],
			isBot: true,
		});
	}

	// ==========================================================================
	// Events Integration
	// ==========================================================================

	/**
	 * Enqueue an event for processing. Always queues (no "already working" rejection).
	 * Returns true if enqueued, false if queue is full (max 5).
	 */
	enqueueEvent(event: TelegramEvent): boolean {
		const queue = this.getQueue(event.channel);
		if (queue.size() >= 5) {
			log.logWarning(`Event queue full for ${event.channel}, discarding: ${event.text.substring(0, 50)}`);
			return false;
		}
		log.logInfo(`Enqueueing event for ${event.channel}: ${event.text.substring(0, 50)}`);
		queue.enqueue(() => this.handler.handleEvent(event, this, true));
		return true;
	}

	// ==========================================================================
	// Private
	// ==========================================================================

	private getQueue(channelId: string): ChannelQueue {
		let queue = this.queues.get(channelId);
		if (!queue) {
			queue = new ChannelQueue();
			this.queues.set(channelId, queue);
		}
		return queue;
	}

	private editKey(channel: string, ts: string): string {
		return `${channel}:${ts}`;
	}

	private resolveWaiters(waiters: EditWaiter[]): void {
		for (const waiter of waiters) waiter.resolve();
	}

	private rejectWaiters(waiters: EditWaiter[], error: unknown): void {
		for (const waiter of waiters) waiter.reject(error);
	}

	private resolveAndClearPendingEdit(key: string): void {
		const pending = this.pendingEdits.get(key);
		if (!pending) return;
		if (pending.timer) clearTimeout(pending.timer);
		this.pendingEdits.delete(key);
		this.resolveWaiters(pending.waiters);
	}

	private enqueueEdit(channel: string, ts: string, text: string): Promise<void> {
		const key = this.editKey(channel, ts);
		const lastText = this.lastEditText.get(key);
		if (lastText === text && !this.pendingEdits.has(key)) {
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			const existing = this.pendingEdits.get(key);
			if (existing) {
				existing.text = text;
				existing.waiters.push({ resolve, reject });
			} else {
				this.pendingEdits.set(key, {
					channel,
					ts,
					text,
					waiters: [{ resolve, reject }],
				});
			}
			this.scheduleEditFlush(key);
		});
	}

	private scheduleEditFlush(key: string): void {
		if (this.processingEditKeys.has(key)) return;
		const pending = this.pendingEdits.get(key);
		if (!pending) return;

		if (pending.timer) clearTimeout(pending.timer);

		const now = Date.now();
		const lastAt = this.lastEditAt.get(key) || 0;
		const minIntervalRemaining = Math.max(0, this.editMinIntervalMs - (now - lastAt));
		const delay = lastAt > 0 ? Math.max(this.editCoalesceMs, minIntervalRemaining) : this.editCoalesceMs;

		pending.timer = setTimeout(() => {
			pending.timer = undefined;
			void this.flushEditKey(key);
		}, delay);
	}

	private async flushEditKey(key: string): Promise<void> {
		if (this.processingEditKeys.has(key)) return;
		this.processingEditKeys.add(key);

		try {
			for (;;) {
				const pending = this.pendingEdits.get(key);
				if (!pending) break;

				this.pendingEdits.delete(key);
				if (pending.timer) clearTimeout(pending.timer);

				const lastText = this.lastEditText.get(key);
				if (lastText === pending.text) {
					this.resolveWaiters(pending.waiters);
					continue;
				}

				const lastAt = this.lastEditAt.get(key) || 0;
				const minIntervalRemaining = this.editMinIntervalMs - (Date.now() - lastAt);
				if (minIntervalRemaining > 0) {
					await this.sleep(minIntervalRemaining);
				}

				try {
					await this.enqueueWrite(() =>
						this.apiCall("editMessageText", {
							chat_id: this.toChatId(pending.channel),
							message_id: Number(pending.ts),
							text: pending.text,
						}),
					);
					this.lastEditText.set(key, pending.text);
					this.lastEditAt.set(key, Date.now());
					this.resolveWaiters(pending.waiters);
				} catch (err) {
					if (err instanceof TelegramApiError && err.message.toLowerCase().includes("message is not modified")) {
						this.lastEditText.set(key, pending.text);
						this.lastEditAt.set(key, Date.now());
						this.resolveWaiters(pending.waiters);
						continue;
					}
					this.rejectWaiters(pending.waiters, err);
				}
			}
		} finally {
			this.processingEditKeys.delete(key);
			if (this.pendingEdits.has(key)) {
				this.scheduleEditFlush(key);
			}
		}
	}

	private async enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
		const task = this.writeChain.then(() => this.executeWrite(fn));
		this.writeChain = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}

	private async executeWrite<T>(fn: () => Promise<T>): Promise<T> {
		for (;;) {
			try {
				return await fn();
			} catch (err) {
				if (err instanceof TelegramApiError && err.retryAfterMs && err.retryAfterMs > 0) {
					await this.sleep(err.retryAfterMs);
					continue;
				}
				throw err;
			}
		}
	}

	private async pollLoop(): Promise<void> {
		while (this.polling) {
			try {
				const updates = await this.apiCall<TelegramUpdate[]>("getUpdates", {
					offset: this.updateOffset,
					timeout: 25,
					allowed_updates: ["message"],
				});

				for (const update of updates) {
					this.updateOffset = update.update_id + 1;
					if (update.message) {
						await this.handleIncomingMessage(update.message);
					}
				}
			} catch (err) {
				log.logWarning("Telegram polling error", err instanceof Error ? err.message : String(err));
				if (err instanceof TelegramApiError && err.retryAfterMs && err.retryAfterMs > 0) {
					await this.sleep(err.retryAfterMs);
				} else {
					await this.sleep(2000);
				}
			}
		}
	}

	private async drainPendingUpdates(): Promise<void> {
		for (;;) {
			const updates = await this.apiCall<TelegramUpdate[]>("getUpdates", {
				offset: this.updateOffset,
				timeout: 0,
				allowed_updates: ["message"],
			});

			if (updates.length === 0) break;
			this.updateOffset = updates[updates.length - 1].update_id + 1;
		}
	}

	private async handleIncomingMessage(message: TelegramMessage): Promise<void> {
		if (!message.from || message.from.is_bot) return;

		this.upsertUser(message.from);
		this.upsertChannel(message.chat, message.from);

		const rawText = (message.text || message.caption || "").trim();
		const files = await this.resolveFiles(message);
		if (!rawText && files.length === 0) return;

		const isDM = message.chat.type === "private";
		const isMention = this.isMentioned(message, rawText);
		const shouldTrigger = isDM || this.triggerMode === "all" || isMention;
		const normalizedText = this.normalizeText(rawText);

		const telegramEvent: TelegramEvent = {
			type: isDM ? "dm" : "mention",
			channel: String(message.chat.id),
			ts: `${message.date}.${String(message.message_id).padStart(6, "0")}`,
			user: String(message.from.id),
			text: normalizedText,
			files,
		};

		// Log all human messages (including channel chatter)
		telegramEvent.attachments = this.logUserMessage(telegramEvent);

		if (!shouldTrigger) return;

		if (this.isStopCommand(rawText) || this.isStopCommand(normalizedText)) {
			if (this.handler.isRunning(telegramEvent.channel)) {
				void this.handler.handleStop(telegramEvent.channel, this);
			} else {
				void this.postMessage(telegramEvent.channel, "Nothing running");
			}
			return;
		}

		if (this.handler.isRunning(telegramEvent.channel)) {
			void this.postMessage(telegramEvent.channel, "Already working. Say stop to cancel.");
			return;
		}

		this.getQueue(telegramEvent.channel).enqueue(() => this.handler.handleEvent(telegramEvent, this));
	}

	/**
	 * Log a user message to log.jsonl (SYNC)
	 * Downloads attachments in background via store
	 */
	private logUserMessage(event: TelegramEvent): Attachment[] {
		const user = this.users.get(event.user);
		const attachments = event.files ? this.store.processAttachments(event.channel, event.files, event.ts) : [];
		this.logToFile(event.channel, {
			date: new Date(parseFloat(event.ts) * 1000).toISOString(),
			ts: event.ts,
			user: event.user,
			userName: user?.userName,
			displayName: user?.displayName,
			text: event.text,
			attachments,
			isBot: false,
		});
		return attachments;
	}

	private upsertUser(user: TelegramUser): void {
		const id = String(user.id);
		const userName = user.username || `user${user.id}`;
		const displayName = `${user.first_name || ""} ${user.last_name || ""}`.trim() || userName;
		this.users.set(id, { id, userName, displayName });
	}

	private upsertChannel(chat: TelegramChat, from: TelegramUser): void {
		const id = String(chat.id);
		let name: string;
		if (chat.type === "private") {
			name = `DM:${from.username || from.first_name || id}`;
		} else {
			name = chat.title || chat.username || id;
		}
		this.channels.set(id, { id, name });
	}

	private isMentioned(message: TelegramMessage, text: string): boolean {
		if (message.reply_to_message?.from?.id && String(message.reply_to_message.from.id) === this.botUserId) {
			return true;
		}

		const botUserName = this.botUserName?.toLowerCase();
		if (botUserName && text.toLowerCase().includes(`@${botUserName}`)) {
			return true;
		}

		const entities = [...(message.entities || []), ...(message.caption_entities || [])];
		for (const entity of entities) {
			if (entity.type === "text_mention" && entity.user && String(entity.user.id) === this.botUserId) {
				return true;
			}
			if (entity.type === "mention" && botUserName) {
				const value = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
				if (value === `@${botUserName}`) return true;
			}
			if (entity.type === "bot_command") {
				const value = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
				// /cmd in groups should trigger this bot; /cmd@other_bot should not.
				if (!value.includes("@")) return true;
				if (botUserName && value.endsWith(`@${botUserName}`)) return true;
			}
		}

		return false;
	}

	private normalizeText(text: string): string {
		let normalized = text;
		if (this.botUserName) {
			const escaped = this.escapeRegExp(this.botUserName);
			// Preserve slash command while removing @bot suffix: /model@bot -> /model
			normalized = normalized.replace(new RegExp(`^/(\\w+)@${escaped}(\\s|$)`, "i"), "/$1$2");
			// Remove mention tokens in normal text
			normalized = normalized.replace(new RegExp(`@${escaped}`, "gi"), "");
		}
		return normalized.trim();
	}

	private isStopCommand(text: string): boolean {
		const normalized = text.trim().toLowerCase();
		if (normalized === "stop" || normalized === "/stop") return true;
		if (this.botUserName && normalized === `/stop@${this.botUserName.toLowerCase()}`) return true;
		return false;
	}

	private async resolveFiles(
		message: TelegramMessage,
	): Promise<Array<{ name?: string; url_private_download?: string; url_private?: string }>> {
		const candidates: Array<{ fileId: string; name: string }> = [];

		if (message.document?.file_id) {
			candidates.push({
				fileId: message.document.file_id,
				name: message.document.file_name || `document_${message.message_id}`,
			});
		}

		if (message.photo && message.photo.length > 0) {
			const largest = message.photo
				.slice()
				.sort((a, b) => (b.file_size || 0) - (a.file_size || 0))[0];
			if (largest?.file_id) {
				candidates.push({ fileId: largest.file_id, name: `photo_${message.message_id}.jpg` });
			}
		}

		if (message.video?.file_id) {
			candidates.push({
				fileId: message.video.file_id,
				name: message.video.file_name || `video_${message.message_id}.mp4`,
			});
		}

		if (message.audio?.file_id) {
			candidates.push({
				fileId: message.audio.file_id,
				name: message.audio.file_name || `audio_${message.message_id}.mp3`,
			});
		}

		if (message.voice?.file_id) {
			candidates.push({
				fileId: message.voice.file_id,
				name: message.voice.file_name || `voice_${message.message_id}.ogg`,
			});
		}

		if (message.animation?.file_id) {
			candidates.push({
				fileId: message.animation.file_id,
				name: message.animation.file_name || `animation_${message.message_id}.gif`,
			});
		}

		const resolved: Array<{ name?: string; url_private_download?: string; url_private?: string }> = [];
		for (const candidate of candidates) {
			try {
				const file = await this.apiCall<TelegramFile>("getFile", { file_id: candidate.fileId });
				if (!file.file_path) continue;
				resolved.push({
					name: candidate.name,
					url_private_download: `${this.fileApiBase}/${file.file_path}`,
				});
			} catch (err) {
				log.logWarning(
					`Failed to resolve Telegram file ${candidate.fileId}`,
					err instanceof Error ? err.message : String(err),
				);
			}
		}
		return resolved;
	}

	private toChatId(channel: string): string | number {
		const n = Number(channel);
		if (!Number.isNaN(n) && Number.isFinite(n)) {
			return n;
		}
		return channel;
	}

	private async apiCall<T>(method: string, payload?: Record<string, unknown>): Promise<T> {
		const response = await fetch(`${this.apiBase}/${method}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload || {}),
		});

		let body: TelegramApiResponse<T> | null = null;
		try {
			body = (await response.json()) as TelegramApiResponse<T>;
		} catch {
			body = null;
		}

		if (!response.ok) {
			const retryAfterMs = (body?.parameters?.retry_after || 0) * 1000;
			throw new TelegramApiError(
				`Telegram API ${method} failed: HTTP ${response.status}${body?.description ? ` (${body.description})` : ""}`,
				response.status,
				retryAfterMs > 0 ? retryAfterMs : undefined,
			);
		}

		if (!body || !body.ok || body.result === undefined) {
			const retryAfterMs = (body?.parameters?.retry_after || 0) * 1000;
			throw new TelegramApiError(
				`Telegram API ${method} failed: ${body?.description || "unknown error"}`,
				body?.error_code,
				retryAfterMs > 0 ? retryAfterMs : undefined,
			);
		}

		return body.result;
	}

	private async apiCallForm<T>(method: string, form: FormData): Promise<T> {
		const response = await fetch(`${this.apiBase}/${method}`, {
			method: "POST",
			body: form,
		});

		let body: TelegramApiResponse<T> | null = null;
		try {
			body = (await response.json()) as TelegramApiResponse<T>;
		} catch {
			body = null;
		}

		if (!response.ok) {
			const retryAfterMs = (body?.parameters?.retry_after || 0) * 1000;
			throw new TelegramApiError(
				`Telegram API ${method} failed: HTTP ${response.status}${body?.description ? ` (${body.description})` : ""}`,
				response.status,
				retryAfterMs > 0 ? retryAfterMs : undefined,
			);
		}

		if (!body || !body.ok || body.result === undefined) {
			const retryAfterMs = (body?.parameters?.retry_after || 0) * 1000;
			throw new TelegramApiError(
				`Telegram API ${method} failed: ${body?.description || "unknown error"}`,
				body?.error_code,
				retryAfterMs > 0 ? retryAfterMs : undefined,
			);
		}

		return body.result;
	}

	private async sleep(ms: number): Promise<void> {
		await new Promise((resolve) => setTimeout(resolve, ms));
	}

	private escapeRegExp(text: string): string {
		return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
}
