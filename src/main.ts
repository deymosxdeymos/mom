#!/usr/bin/env node

import { join, resolve } from "path";
import { type AgentRunner, getOrCreateRunner, type LiveUserMessage } from "./agent.js";
import { createEventsWatcher } from "./events.js";
import * as log from "./log.js";
import { parseSandboxArg, type SandboxConfig, validateSandbox } from "./sandbox.js";
import {
	type MomHandler,
	type QueueDropMode,
	type TelegramBot,
	TelegramBot as TelegramBotClass,
	type TelegramEvent,
} from "./telegram.js";
import { ChannelStore } from "./store.js";

// ============================================================================
// Config
// ============================================================================

const MOM_TELEGRAM_BOT_TOKEN = process.env.MOM_TELEGRAM_BOT_TOKEN;
const MOM_TELEGRAM_TRIGGER_MODE = process.env.MOM_TELEGRAM_TRIGGER_MODE;
const MOM_TELEGRAM_REPLAY_PENDING = process.env.MOM_TELEGRAM_REPLAY_PENDING;

interface ParsedArgs {
	workingDir?: string;
	sandbox: SandboxConfig;
}

function parseArgs(): ParsedArgs {
	const args = process.argv.slice(2);
	let sandbox: SandboxConfig = { type: "host" };
	let workingDir: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("--sandbox=")) {
			sandbox = parseSandboxArg(arg.slice("--sandbox=".length));
		} else if (arg === "--sandbox") {
			sandbox = parseSandboxArg(args[++i] || "");
		} else if (!arg.startsWith("-")) {
			workingDir = arg;
		}
	}

	return {
		workingDir: workingDir ? resolve(workingDir) : undefined,
		sandbox,
	};
}

const parsedArgs = parseArgs();

// Normal bot mode - require working dir
if (!parsedArgs.workingDir) {
	console.error("Usage: mom [--sandbox=host|docker:<name>] <working-directory>");
	process.exit(1);
}

const { workingDir, sandbox } = { workingDir: parsedArgs.workingDir, sandbox: parsedArgs.sandbox };

if (!MOM_TELEGRAM_BOT_TOKEN) {
	console.error("Missing env: MOM_TELEGRAM_BOT_TOKEN");
	process.exit(1);
}

const triggerMode = MOM_TELEGRAM_TRIGGER_MODE === "all" ? "all" : "mentions";
if (MOM_TELEGRAM_TRIGGER_MODE && MOM_TELEGRAM_TRIGGER_MODE !== "all" && MOM_TELEGRAM_TRIGGER_MODE !== "mentions") {
	log.logWarning(
		`Invalid MOM_TELEGRAM_TRIGGER_MODE='${MOM_TELEGRAM_TRIGGER_MODE}', using 'mentions'`,
	);
}

const replayPending = ["1", "true", "yes", "on"].includes((MOM_TELEGRAM_REPLAY_PENDING || "").toLowerCase());

await validateSandbox(sandbox);

// ============================================================================
// State (per channel)
// ============================================================================

interface ChannelState {
	running: boolean;
	runner: AgentRunner;
	store: ChannelStore;
	stopRequested: boolean;
	stopMessageTs?: string;
	staleCutoffMs: number;
}

const channelStates = new Map<string, ChannelState>();

function getState(channelId: string): ChannelState {
	let state = channelStates.get(channelId);
	if (!state) {
		const channelDir = join(workingDir, channelId);
		state = {
			running: false,
			runner: getOrCreateRunner(sandbox, channelId, channelDir),
			store: new ChannelStore({ workingDir, botToken: MOM_TELEGRAM_BOT_TOKEN! }),
			stopRequested: false,
			staleCutoffMs: 0,
		};
		channelStates.set(channelId, state);
	}
	return state;
}

// ============================================================================
// Create TelegramContext adapter
// ============================================================================

function createTelegramContext(event: TelegramEvent, bot: TelegramBot, state: ChannelState, isEvent?: boolean) {
	let messageTs: string | null = null;
	const threadMessageTs: string[] = [];
	let accumulatedText = "";
	let isWorking = true;
	const workingIndicator = " ...";
	let updatePromise = Promise.resolve();

	const user = bot.getUser(event.user);

	// Extract event filename for status message
	const eventFilename = isEvent ? event.text.match(/^\[EVENT:([^:]+):/)?.[1] : undefined;

	return {
		message: {
			text: event.text,
			rawText: event.text,
			user: event.user,
			userName: user?.userName,
			channel: event.channel,
			ts: event.ts,
			attachments: (event.attachments || []).map((a) => ({ local: a.local })),
		},
		channelName: bot.getChannel(event.channel)?.name,
		store: state.store,
		channels: bot.getAllChannels().map((c) => ({ id: c.id, name: c.name })),
		users: bot.getAllUsers().map((u) => ({ id: u.id, userName: u.userName, displayName: u.displayName })),

		respond: async (text: string, shouldLog = true) => {
			updatePromise = updatePromise.then(async () => {
				accumulatedText = accumulatedText ? `${accumulatedText}\n${text}` : text;
				const displayText = isWorking ? accumulatedText + workingIndicator : accumulatedText;

				if (messageTs) {
					await bot.updateMessage(event.channel, messageTs, displayText);
				} else {
					messageTs = await bot.postMessage(event.channel, displayText);
				}

				if (shouldLog && messageTs) {
					bot.logBotResponse(event.channel, text, messageTs);
				}
			});
			await updatePromise;
		},

		replaceMessage: async (text: string) => {
			updatePromise = updatePromise.then(async () => {
				accumulatedText = text;
				const displayText = isWorking ? accumulatedText + workingIndicator : accumulatedText;
				if (messageTs) {
					await bot.updateMessage(event.channel, messageTs, displayText);
				} else {
					messageTs = await bot.postMessage(event.channel, displayText);
				}
			});
			await updatePromise;
		},

		respondInThread: async (text: string) => {
			updatePromise = updatePromise.then(async () => {
				if (messageTs) {
					const ts = await bot.postInThread(event.channel, messageTs, text);
					threadMessageTs.push(ts);
				}
			});
			await updatePromise;
		},

		setTyping: async (_isTyping: boolean) => {
			// Intentionally disabled: don't post placeholder "Thinking..." messages.
		},

		uploadFile: async (filePath: string, title?: string) => {
			await bot.uploadFile(event.channel, filePath, title);
		},

		setWorking: async (working: boolean) => {
			updatePromise = updatePromise.then(async () => {
				isWorking = working;
				if (messageTs) {
					const displayText = isWorking ? accumulatedText + workingIndicator : accumulatedText;
					await bot.updateMessage(event.channel, messageTs, displayText);
				}
			});
			await updatePromise;
		},

		deleteMessage: async () => {
			updatePromise = updatePromise.then(async () => {
				// Delete thread messages first (in reverse order)
				for (let i = threadMessageTs.length - 1; i >= 0; i--) {
					try {
						await bot.deleteMessage(event.channel, threadMessageTs[i]);
					} catch {
						// Ignore errors deleting thread messages
					}
				}
				threadMessageTs.length = 0;
				// Then delete main message
				if (messageTs) {
					await bot.deleteMessage(event.channel, messageTs);
					messageTs = null;
				}
			});
			await updatePromise;
		},
	};
}

async function postAndLog(bot: TelegramBot, channelId: string, text: string): Promise<void> {
	const ts = await bot.postMessage(channelId, text);
	bot.logBotResponse(channelId, text, ts);
}

function splitArgs(input: string): string[] {
	return input.trim().split(/\s+/).filter(Boolean);
}

function parseEventTsMs(ts: string): number {
	const numeric = parseFloat(ts);
	if (Number.isFinite(numeric)) {
		if (ts.includes(".")) {
			return Math.floor(numeric * 1000);
		}
		if (numeric > 1e12) return Math.floor(numeric);
		return Math.floor(numeric * 1000);
	}
	return Date.now();
}

async function handleControlCommand(event: TelegramEvent, bot: TelegramBot, state: ChannelState): Promise<boolean> {
	const text = event.text.trim();
	if (
		!text.startsWith("/model") &&
		!text.startsWith("/reasoning") &&
		!text.startsWith("/busy") &&
		!text.startsWith("/queue")
	) {
		return false;
	}

	const [command, ...rest] = splitArgs(text);

	if (command === "/model") {
		if (rest.length === 0 || rest[0] === "show") {
			const status = state.runner.getModelStatus();
			await postAndLog(
				bot,
				event.channel,
				[
					`model: ${status.provider}/${status.modelId}`,
					`reasoning: ${status.thinkingLevel}${status.reasoning ? "" : " (model does not support reasoning)"}`,
					`available reasoning levels: ${status.availableThinkingLevels.join(", ")}`,
				].join("\n"),
			);
			return true;
		}

		if (rest[0] === "set") {
			if (rest.length < 2) {
				await postAndLog(bot, event.channel, "usage: /model set <provider/model>");
				return true;
			}
			const pattern = rest.slice(1).join(" ");
			const result = await state.runner.setModelByPattern(pattern);
			await postAndLog(bot, event.channel, result.ok ? `✓ ${result.message}` : `✗ ${result.message}`);
			return true;
		}

		if (rest[0] === "clear") {
			const result = await state.runner.clearModel();
			await postAndLog(bot, event.channel, result.ok ? `✓ ${result.message}` : `✗ ${result.message}`);
			return true;
		}

		await postAndLog(bot, event.channel, "usage: /model, /model set <provider/model>, /model clear");
		return true;
	}

	if (command === "/reasoning") {
		if (rest.length === 0 || rest[0] === "show") {
			const status = state.runner.getModelStatus();
			await postAndLog(
				bot,
				event.channel,
				[
					`model: ${status.provider}/${status.modelId}`,
					`reasoning: ${status.thinkingLevel}`,
					`available levels: ${status.availableThinkingLevels.join(", ")}`,
				].join("\n"),
			);
			return true;
		}

		if (rest[0] === "set") {
			if (rest.length < 2) {
				await postAndLog(bot, event.channel, "usage: /reasoning set <off|minimal|low|medium|high>");
				return true;
			}
			const level = rest[1];
			const result = state.runner.setReasoningLevel(level);
			await postAndLog(bot, event.channel, result.ok ? `✓ ${result.message}` : `✗ ${result.message}`);
			return true;
		}

		if (rest[0] === "clear") {
			const result = state.runner.clearReasoningLevel();
			await postAndLog(bot, event.channel, result.ok ? `✓ ${result.message}` : `✗ ${result.message}`);
			return true;
		}

		await postAndLog(
			bot,
			event.channel,
			"usage: /reasoning, /reasoning set <off|minimal|low|medium|high>, /reasoning clear",
		);
		return true;
	}

	if (command === "/busy") {
		const formatStatus = () => {
			const status = state.runner.getBusyStatus();
			return [
				`busy input: ${status.busyInputMode}`,
				`steering mode: ${status.steeringMode}`,
				`follow-up mode: ${status.followUpMode}`,
				`pending steering: ${status.pendingSteering}`,
				`pending follow-up: ${status.pendingFollowUp}`,
			].join("\n");
		};

		if (rest.length === 0 || rest[0] === "show") {
			await postAndLog(bot, event.channel, formatStatus());
			return true;
		}

		if (rest[0] === "set") {
			const mode = rest[1]?.toLowerCase();
			if (mode !== "steer" && mode !== "followup" && mode !== "follow-up") {
				await postAndLog(bot, event.channel, "usage: /busy set <steer|followup>");
				return true;
			}
			state.runner.setBusyInputMode(mode === "steer" ? "steer" : "followUp");
			await postAndLog(bot, event.channel, `✓ ${formatStatus()}`);
			return true;
		}

		if (rest[0] === "steering") {
			const mode = rest[1];
			if (mode !== "all" && mode !== "one-at-a-time") {
				await postAndLog(bot, event.channel, "usage: /busy steering <all|one-at-a-time>");
				return true;
			}
			state.runner.setSteeringMode(mode);
			await postAndLog(bot, event.channel, `✓ ${formatStatus()}`);
			return true;
		}

		if (rest[0] === "followup" || rest[0] === "follow-up") {
			const mode = rest[1];
			if (mode !== "all" && mode !== "one-at-a-time") {
				await postAndLog(bot, event.channel, "usage: /busy followup <all|one-at-a-time>");
				return true;
			}
			state.runner.setFollowUpMode(mode);
			await postAndLog(bot, event.channel, `✓ ${formatStatus()}`);
			return true;
		}

		await postAndLog(
			bot,
			event.channel,
			"usage: /busy, /busy set <steer|followup>, /busy steering <all|one-at-a-time>, /busy followup <all|one-at-a-time>",
		);
		return true;
	}

	if (command === "/queue") {
		const formatQueue = () => {
			const status = bot.getQueueStatus(event.channel);
			return [
				`pending: ${status.pending}${status.hasSummary ? " (+summary)" : ""}`,
				`cap: ${status.policy.cap}`,
				`drop: ${status.policy.drop}`,
				`debounceMs: ${status.policy.debounceMs}`,
				`dedupeMs: ${status.policy.dedupeMs}`,
			].join("\n");
		};

		if (rest.length === 0 || rest[0] === "show") {
			await postAndLog(bot, event.channel, formatQueue());
			return true;
		}

		if (rest[0] === "clear") {
			const dropped = bot.clearQueue(event.channel);
			await postAndLog(bot, event.channel, dropped > 0 ? `✓ Cleared ${dropped} queued item(s).` : "Queue already empty.");
			return true;
		}

		if (rest[0] === "set") {
			const key = rest[1]?.toLowerCase();
			const value = rest[2];
			if (!key || value === undefined) {
				await postAndLog(
					bot,
					event.channel,
					"usage: /queue set <cap|drop|debounce|dedupe> <value>",
				);
				return true;
			}

			if (key === "cap") {
				const cap = Number(value);
				if (!Number.isFinite(cap)) {
					await postAndLog(bot, event.channel, "cap must be a number");
					return true;
				}
				bot.setQueuePolicy(event.channel, { cap });
				await postAndLog(bot, event.channel, `✓ ${formatQueue()}`);
				return true;
			}

			if (key === "drop") {
				const drop = value.toLowerCase() as QueueDropMode;
				if (drop !== "new" && drop !== "old" && drop !== "summarize") {
					await postAndLog(bot, event.channel, "drop must be one of: new, old, summarize");
					return true;
				}
				bot.setQueuePolicy(event.channel, { drop });
				await postAndLog(bot, event.channel, `✓ ${formatQueue()}`);
				return true;
			}

			if (key === "debounce") {
				const debounceMs = Number(value);
				if (!Number.isFinite(debounceMs)) {
					await postAndLog(bot, event.channel, "debounce must be a number (ms)");
					return true;
				}
				bot.setQueuePolicy(event.channel, { debounceMs });
				await postAndLog(bot, event.channel, `✓ ${formatQueue()}`);
				return true;
			}

			if (key === "dedupe") {
				const dedupeMs = Number(value);
				if (!Number.isFinite(dedupeMs)) {
					await postAndLog(bot, event.channel, "dedupe must be a number (ms)");
					return true;
				}
				bot.setQueuePolicy(event.channel, { dedupeMs });
				await postAndLog(bot, event.channel, `✓ ${formatQueue()}`);
				return true;
			}

			await postAndLog(bot, event.channel, "usage: /queue set <cap|drop|debounce|dedupe> <value>");
			return true;
		}

		await postAndLog(
			bot,
			event.channel,
			"usage: /queue, /queue set <cap|drop|debounce|dedupe> <value>, /queue clear",
		);
		return true;
	}

	return false;
}

// ============================================================================
// Handler
// ============================================================================

const handler: MomHandler = {
	isRunning(channelId: string): boolean {
		const state = channelStates.get(channelId);
		return state?.running ?? false;
	},

	async handleWhileRunning(
		event: TelegramEvent,
		bot: TelegramBot,
	): Promise<{ accepted: boolean; delivery?: "steer" | "followUp" }> {
		const state = channelStates.get(event.channel);
		if (!state?.running) return { accepted: false };

		const user = bot.getUser(event.user);
		const message: LiveUserMessage = {
			userName: user?.userName,
			text: event.text,
			ts: event.ts,
			attachments: (event.attachments || []).map((attachment) => ({ local: attachment.local })),
		};

		return state.runner.enqueueWhileRunning(message);
	},

	async handleStop(channelId: string, bot: TelegramBot, command: "stop" | "cancel", stopTs: string): Promise<void> {
		const state = channelStates.get(channelId);
		if (state?.running) {
			const cutoffMs = parseEventTsMs(stopTs);
			state.stopRequested = true;
			state.staleCutoffMs = Math.max(state.staleCutoffMs, cutoffMs);
			const droppedQueue = bot.clearQueue(channelId);
			const droppedPending = state.runner.clearPendingMessages();
			const droppedTotal = droppedQueue + droppedPending.steering + droppedPending.followUp;
			state.runner.abort({ reason: command, cutoffMs });
			const ts = await bot.postMessage(
				channelId,
				droppedTotal > 0
					? `Stopping... cleared ${droppedTotal} queued item(s).`
					: "Stopping...",
			);
			state.stopMessageTs = ts; // Save for updating later
		} else {
			const droppedQueue = bot.clearQueue(channelId);
			if (droppedQueue > 0) {
				await bot.postMessage(channelId, `Cleared ${droppedQueue} queued item(s).`);
			} else {
				await bot.postMessage(channelId, "Nothing running");
			}
		}
	},

	async handleEvent(event: TelegramEvent, bot: TelegramBot, isEvent?: boolean): Promise<void> {
		const state = getState(event.channel);
		const eventTsMs = parseEventTsMs(event.ts);

		if (eventTsMs <= state.staleCutoffMs) {
			log.logInfo(`[${event.channel}] Skipping stale queued event after stop/cancel: ${event.text.substring(0, 50)}`);
			return;
		}

		if (!isEvent) {
			const wasHandled = await handleControlCommand(event, bot, state);
			if (wasHandled) return;
		}

		// Start run
		state.running = true;
		state.stopRequested = false;

		log.logInfo(`[${event.channel}] Starting run: ${event.text.substring(0, 50)}`);

		try {
			// Create context adapter
			const ctx = createTelegramContext(event, bot, state, isEvent);

			// Run the agent
			await ctx.setTyping(true);
			await ctx.setWorking(true);
			const result = await state.runner.run(ctx as any, state.store);
			await ctx.setWorking(false);

			if (result.stopReason === "aborted" && state.stopRequested) {
				if (state.stopMessageTs) {
					await bot.updateMessage(event.channel, state.stopMessageTs, "Stopped");
					state.stopMessageTs = undefined;
				} else {
					await bot.postMessage(event.channel, "Stopped");
				}
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log.logWarning(`[${event.channel}] Run error`, message);
			try {
				await bot.postMessage(event.channel, `Error: ${message}`);
			} catch {
				// ignore secondary post error
			}
		} finally {
			state.running = false;
		}
	},
};

// ============================================================================
// Start
// ============================================================================

log.logStartup(workingDir, sandbox.type === "host" ? "host" : `docker:${sandbox.container}`);

// Shared store for attachment downloads (also used per-channel in getState)
const sharedStore = new ChannelStore({ workingDir, botToken: MOM_TELEGRAM_BOT_TOKEN! });

const bot = new TelegramBotClass(handler, {
	botToken: MOM_TELEGRAM_BOT_TOKEN,
	workingDir,
	store: sharedStore,
	triggerMode,
	replayPending,
});

// Start events watcher after bot is connected
const eventsWatcher = createEventsWatcher(workingDir, bot);

// Handle shutdown
process.on("SIGINT", () => {
	log.logInfo("Shutting down...");
	eventsWatcher.stop();
	process.exit(0);
});

process.on("SIGTERM", () => {
	log.logInfo("Shutting down...");
	eventsWatcher.stop();
	process.exit(0);
});

try {
	await bot.start();
	eventsWatcher.start();
} catch (err) {
	log.logWarning("Failed to start bot", err instanceof Error ? err.message : String(err));
	process.exit(1);
}
