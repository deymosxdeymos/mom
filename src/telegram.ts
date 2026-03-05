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

export type CancelCommand = "stop" | "cancel";
export type BusyDeliveryMode = "steer" | "followUp";
export type QueueDropMode = "new" | "old" | "summarize";

export interface QueuePolicy {
	cap: number;
	drop: QueueDropMode;
	debounceMs: number;
	dedupeMs: number;
}

export interface QueueStatus {
	pending: number;
	policy: QueuePolicy;
	hasSummary: boolean;
}

export interface MomHandler {
	/**
	 * Check if channel is currently running (SYNC)
	 */
	isRunning(channelId: string): boolean;

	/**
	 * Handle a user message while a run is active.
	 * Return whether message was accepted by the active run, plus delivery mode if accepted.
	 */
	handleWhileRunning(
		event: TelegramEvent,
		bot: TelegramBot,
	): Promise<{ accepted: boolean; delivery?: BusyDeliveryMode }>;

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
	handleStop(channelId: string, bot: TelegramBot, command: CancelCommand, stopTs: string): Promise<void>;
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

const TELEGRAM_PARSE_ERROR_RE = /can't parse entities|parse entities|find end of the entity/i;
const TELEGRAM_UNSUPPORTED_METHOD_RE = /method .* not found|unknown method|not available/i;

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text: string): string {
	return escapeHtml(text).replace(/"/g, "&quot;");
}

function renderTelegramHtml(text: string): string {
	const blocks: string[] = [];
	let rendered = text.replace(/```(?:[^\n]*)\n?([\s\S]*?)```/g, (_match, code: string) => {
		const token = `\u0000BLOCK${blocks.length}\u0000`;
		blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
		return token;
	});

	const inlines: string[] = [];
	rendered = rendered.replace(/`([^`\n]+)`/g, (_match, code: string) => {
		const token = `\u0000INLINE${inlines.length}\u0000`;
		inlines.push(`<code>${escapeHtml(code)}</code>`);
		return token;
	});

	rendered = escapeHtml(rendered);
	rendered = rendered.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_match, label: string, url: string) => {
		return `<a href="${escapeHtmlAttr(url)}">${label}</a>`;
	});
	rendered = rendered.replace(/\|\|(.+?)\|\|/g, "<tg-spoiler>$1</tg-spoiler>");
	rendered = rendered.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
	rendered = rendered.replace(/(^|[\s(>])\*(\S(?:[\s\S]*?\S)?)\*(?=$|[\s).,!?:;<])/g, "$1<b>$2</b>");
	rendered = rendered.replace(/(^|[\s(>])_(\S(?:[\s\S]*?\S)?)_(?=$|[\s).,!?:;<])/g, "$1<i>$2</i>");
	rendered = rendered.replace(/~~(.+?)~~/g, "<s>$1</s>");

	rendered = rendered.replace(/\u0000INLINE(\d+)\u0000/g, (_match, index: string) => inlines[Number(index)] || "");
	rendered = rendered.replace(/\u0000BLOCK(\d+)\u0000/g, (_match, index: string) => blocks[Number(index)] || "");

	return rendered;
}

function isTelegramParseError(err: unknown): boolean {
	return err instanceof TelegramApiError && TELEGRAM_PARSE_ERROR_RE.test(err.message);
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

	clear(): number {
		const cleared = this.queue.length;
		this.queue = [];
		return cleared;
	}

	dropOldest(): boolean {
		if (this.queue.length === 0) return false;
		this.queue.shift();
		return true;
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

type QueueEnqueueOutcome = "enqueued" | "dropped" | "deduped" | "debounced" | "summarized" | "replaced_old";

interface OverflowSummary {
	count: number;
	samples: string[];
	lastTs: string;
	type: TelegramEvent["type"];
	user: string;
	isEvent: boolean;
}

const DEFAULT_QUEUE_POLICY: QueuePolicy = {
	cap: 5,
	drop: "new",
	debounceMs: 0,
	dedupeMs: 0,
};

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
	private queuePolicies = new Map<string, QueuePolicy>();
	private lastQueuedState = new Map<string, { at: number; text: string }>();
	private overflowSummaries = new Map<string, OverflowSummary>();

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
	private readonly editCoalesceMsPrivate = 120;
	private readonly editMinIntervalMsPrivate = 220;
	private supportsMessageDraft: boolean | null = null;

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

	getQueuePolicy(channelId: string): QueuePolicy {
		return { ...(this.queuePolicies.get(channelId) || DEFAULT_QUEUE_POLICY) };
	}

	setQueuePolicy(channelId: string, patch: Partial<QueuePolicy>): QueuePolicy {
		const current = this.getQueuePolicy(channelId);
		const next: QueuePolicy = {
			cap: Number.isFinite(patch.cap) ? Math.max(1, Math.min(50, Math.floor(patch.cap!))) : current.cap,
			drop:
				patch.drop === "new" || patch.drop === "old" || patch.drop === "summarize"
					? patch.drop
					: current.drop,
			debounceMs: Number.isFinite(patch.debounceMs)
				? Math.max(0, Math.min(60000, Math.floor(patch.debounceMs!)))
				: current.debounceMs,
			dedupeMs: Number.isFinite(patch.dedupeMs)
				? Math.max(0, Math.min(60000, Math.floor(patch.dedupeMs!)))
				: current.dedupeMs,
		};
		this.queuePolicies.set(channelId, next);
		return { ...next };
	}

	getQueueStatus(channelId: string): QueueStatus {
		return {
			pending: this.getQueue(channelId).size(),
			policy: this.getQueuePolicy(channelId),
			hasSummary: this.overflowSummaries.has(channelId),
		};
	}

	clearQueue(channelId: string): number {
		this.overflowSummaries.delete(channelId);
		const dropped = this.getQueue(channelId).clear();
		return dropped;
	}

	async postMessage(channel: string, text: string): Promise<string> {
		const htmlText = renderTelegramHtml(text);
		const result = await this.enqueueWrite(async () => {
			try {
				return await this.apiCall<TelegramMessage>("sendMessage", {
					chat_id: this.toChatId(channel),
					text: htmlText,
					parse_mode: "HTML",
				});
			} catch (err) {
				if (!isTelegramParseError(err)) throw err;
				return await this.apiCall<TelegramMessage>("sendMessage", {
					chat_id: this.toChatId(channel),
					text,
				});
			}
		});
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
		const htmlText = renderTelegramHtml(text);
		const result = await this.enqueueWrite(async () => {
			try {
				return await this.apiCall<TelegramMessage>("sendMessage", {
					chat_id: this.toChatId(channel),
					reply_to_message_id: Number(threadTs),
					text: htmlText,
					parse_mode: "HTML",
				});
			} catch (err) {
				if (!isTelegramParseError(err)) throw err;
				return await this.apiCall<TelegramMessage>("sendMessage", {
					chat_id: this.toChatId(channel),
					reply_to_message_id: Number(threadTs),
					text,
				});
			}
		});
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
	 * Returns true if accepted, false if dropped.
	 */
	enqueueEvent(event: TelegramEvent): boolean {
		const outcome = this.enqueueByPolicy(event, true);
		if (outcome === "dropped" || outcome === "deduped" || outcome === "debounced") {
			log.logWarning(`Event queue discarded (${outcome}) for ${event.channel}: ${event.text.substring(0, 50)}`);
			return false;
		}
		log.logInfo(`Enqueueing event for ${event.channel} (${outcome}): ${event.text.substring(0, 50)}`);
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

	private enqueueByPolicy(event: TelegramEvent, isEvent: boolean): QueueEnqueueOutcome {
		const queue = this.getQueue(event.channel);
		const policy = this.getQueuePolicy(event.channel);
		const now = Date.now();
		const text = event.text.trim();
		const last = this.lastQueuedState.get(event.channel);

		if (policy.dedupeMs > 0 && last && now - last.at <= policy.dedupeMs && last.text === text) {
			return "deduped";
		}

		if (policy.debounceMs > 0 && last && now - last.at <= policy.debounceMs) {
			if (policy.drop === "summarize") {
				return this.enqueueOrUpdateSummary(event, isEvent, queue, policy);
			}
			return "debounced";
		}

		if (queue.size() >= policy.cap) {
			if (policy.drop === "new") {
				return "dropped";
			}
			if (policy.drop === "old") {
				queue.dropOldest();
				queue.enqueue(() => this.handler.handleEvent(event, this, isEvent));
				this.lastQueuedState.set(event.channel, { at: now, text });
				return "replaced_old";
			}
			return this.enqueueOrUpdateSummary(event, isEvent, queue, policy);
		}

		queue.enqueue(() => this.handler.handleEvent(event, this, isEvent));
		this.lastQueuedState.set(event.channel, { at: now, text });
		return "enqueued";
	}

	private enqueueOrUpdateSummary(
		event: TelegramEvent,
		isEvent: boolean,
		queue: ChannelQueue,
		policy: QueuePolicy,
	): QueueEnqueueOutcome {
		const key = event.channel;
		let summary = this.overflowSummaries.get(key);
		if (!summary) {
			summary = {
				count: 0,
				samples: [],
				lastTs: event.ts,
				type: event.type,
				user: event.user,
				isEvent,
			};
			this.overflowSummaries.set(key, summary);

			if (queue.size() >= policy.cap) {
				queue.dropOldest();
			}

			queue.enqueue(async () => {
				const current = this.overflowSummaries.get(key);
				if (!current) return;
				this.overflowSummaries.delete(key);
				const summaryEvent: TelegramEvent = {
					type: current.type,
					channel: key,
					ts: current.lastTs,
					user: current.user,
					text: this.renderQueueSummaryMessage(current),
				};
				await this.handler.handleEvent(summaryEvent, this, current.isEvent);
			});
		}

		summary.count += 1;
		summary.lastTs = event.ts;
		summary.user = event.user;
		if (summary.samples.length < 5) {
			summary.samples.push(event.text.trim());
		}

		this.lastQueuedState.set(event.channel, { at: Date.now(), text: event.text.trim() });
		return "summarized";
	}

	private renderQueueSummaryMessage(summary: OverflowSummary): string {
		const lines = summary.samples
			.map((text, index) => `${index + 1}. ${text}`)
			.join("\n");
		return [
			`[QUEUE SUMMARY] ${summary.count} queued messages were condensed because the queue was full.`,
			lines ? `Samples:\n${lines}` : "",
			"Respond to this condensed context and continue.",
		]
			.filter(Boolean)
			.join("\n\n");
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

		const isPrivate = this.isPrivateChannel(pending.channel);
		const coalesceMs = isPrivate ? this.editCoalesceMsPrivate : this.editCoalesceMs;
		const minIntervalMs = isPrivate ? this.editMinIntervalMsPrivate : this.editMinIntervalMs;
		const now = Date.now();
		const lastAt = this.lastEditAt.get(key) || 0;
		const minIntervalRemaining = Math.max(0, minIntervalMs - (now - lastAt));
		const delay = lastAt > 0 ? Math.max(coalesceMs, minIntervalRemaining) : coalesceMs;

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
					const isPrivate = this.isPrivateChannel(pending.channel);
					const minIntervalMs = isPrivate ? this.editMinIntervalMsPrivate : this.editMinIntervalMs;
					const minIntervalRemaining = minIntervalMs - (Date.now() - lastAt);
				if (minIntervalRemaining > 0) {
					await this.sleep(minIntervalRemaining);
				}

					try {
						const usedDraft = await this.trySendMessageDraft(pending.channel, pending.ts, pending.text);
						if (!usedDraft) {
							const htmlText = renderTelegramHtml(pending.text);
							await this.enqueueWrite(async () => {
								try {
									await this.apiCall("editMessageText", {
										chat_id: this.toChatId(pending.channel),
										message_id: Number(pending.ts),
										text: htmlText,
										parse_mode: "HTML",
									});
								} catch (err) {
									if (!isTelegramParseError(err)) throw err;
									await this.apiCall("editMessageText", {
										chat_id: this.toChatId(pending.channel),
										message_id: Number(pending.ts),
										text: pending.text,
									});
								}
							});
						}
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

	private isPrivateChannel(channel: string): boolean {
		const channelInfo = this.channels.get(channel);
		if (channelInfo?.name?.startsWith("DM:")) return true;
		const n = Number(channel);
		return Number.isFinite(n) && n > 0;
	}

	private isUnsupportedMethodError(err: unknown): boolean {
		return err instanceof TelegramApiError && TELEGRAM_UNSUPPORTED_METHOD_RE.test(err.message.toLowerCase());
	}

	private async trySendMessageDraft(channel: string, ts: string, text: string): Promise<boolean> {
		if (this.supportsMessageDraft === false) return false;
		if (!this.isPrivateChannel(channel)) return false;

		try {
			const htmlText = renderTelegramHtml(text);
			await this.enqueueWrite(async () => {
				try {
					await this.apiCall("sendMessageDraft", {
						chat_id: this.toChatId(channel),
						message_id: Number(ts),
						text: htmlText,
						parse_mode: "HTML",
					});
				} catch (err) {
					if (!isTelegramParseError(err)) throw err;
					await this.apiCall("sendMessageDraft", {
						chat_id: this.toChatId(channel),
						message_id: Number(ts),
						text,
					});
				}
			});
			this.supportsMessageDraft = true;
			return true;
		} catch (err) {
			if (this.isUnsupportedMethodError(err)) {
				this.supportsMessageDraft = false;
				log.logInfo("Telegram API sendMessageDraft unavailable; falling back to editMessageText");
				return false;
			}
			if (err instanceof TelegramApiError) {
				this.supportsMessageDraft = false;
				log.logWarning("Telegram API sendMessageDraft failed; disabling draft mode", err.message);
				return false;
			}
			throw err;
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

		const cancelCommand = this.parseCancelCommand(rawText) || this.parseCancelCommand(normalizedText);
		if (cancelCommand) {
			if (this.handler.isRunning(telegramEvent.channel)) {
				void this.handler.handleStop(telegramEvent.channel, this, cancelCommand, telegramEvent.ts);
			} else {
				void this.postMessage(telegramEvent.channel, "Nothing running");
			}
			return;
		}

		const isControlCommand = this.isControlCommand(normalizedText);

		if (this.handler.isRunning(telegramEvent.channel)) {
			if (isControlCommand) {
				if (this.isQueueClearCommand(normalizedText)) {
					const dropped = this.clearQueue(telegramEvent.channel);
					void this.postMessage(
						telegramEvent.channel,
						dropped > 0 ? `✓ Cleared ${dropped} queued item(s).` : "Queue already empty.",
					);
					return;
				}

				const queueOutcome = this.enqueueByPolicy(telegramEvent, false);
				if (queueOutcome === "dropped") {
					void this.postMessage(telegramEvent.channel, "Queue full. Say stop to cancel or wait.");
					return;
				}
				void this.postMessage(telegramEvent.channel, "Queued control command.");
				return;
			}

			const runningResult = await this.handler.handleWhileRunning(telegramEvent, this);
			if (runningResult.accepted) {
				if (runningResult.delivery === "followUp") {
					void this.postMessage(telegramEvent.channel, "Queued as follow-up for the current run.");
				} else {
					void this.postMessage(telegramEvent.channel, "Steering current run.");
				}
				return;
			}

			const queueOutcome = this.enqueueByPolicy(telegramEvent, false);
			if (queueOutcome === "dropped") {
				void this.postMessage(telegramEvent.channel, "Queue full. Say stop to cancel or wait.");
				return;
			}
			if (queueOutcome === "deduped") {
				void this.postMessage(telegramEvent.channel, "Already queued.");
				return;
			}
			if (queueOutcome === "debounced") {
				void this.postMessage(telegramEvent.channel, "Debounced. Try again in a moment.");
				return;
			}
			if (queueOutcome === "summarized") {
				void this.postMessage(telegramEvent.channel, "Queue busy. I condensed this into a queued summary.");
				return;
			}
			void this.postMessage(telegramEvent.channel, "Queued. I’ll reply after the current run.");
			return;
		}

		const queueOutcome = this.enqueueByPolicy(telegramEvent, false);
		if (queueOutcome === "dropped") {
			void this.postMessage(telegramEvent.channel, "Queue full. Try again shortly.");
		}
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

	private parseCancelCommand(text: string): CancelCommand | null {
		const normalized = text.trim().toLowerCase();
		if (normalized === "stop" || normalized === "/stop") return "stop";
		if (normalized === "cancel" || normalized === "/cancel") return "cancel";
		if (this.botUserName) {
			const bot = this.botUserName.toLowerCase();
			if (normalized === `/stop@${bot}`) return "stop";
			if (normalized === `/cancel@${bot}`) return "cancel";
		}
		return null;
	}

	private isControlCommand(text: string): boolean {
		const normalized = text.trim().toLowerCase();
		return (
			normalized.startsWith("/model") ||
			normalized.startsWith("/reasoning") ||
			normalized.startsWith("/busy") ||
			normalized.startsWith("/queue")
		);
	}

	private isQueueClearCommand(text: string): boolean {
		const parts = text.trim().toLowerCase().split(/\s+/);
		return parts[0] === "/queue" && parts[1] === "clear";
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
