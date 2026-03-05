import { Agent, type AgentEvent, type ThinkingLevel } from "@mariozechner/pi-agent-core";
import { getModel, type ImageContent } from "@mariozechner/pi-ai";
import {
	AgentSession,
	AuthStorage,
	convertToLlm,
	createExtensionRuntime,
	formatSkillsForPrompt,
	loadSkillsFromDir,
	ModelRegistry,
	type ResourceLoader,
	SessionManager,
	type Skill,
} from "@mariozechner/pi-coding-agent";
import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { basename, isAbsolute, join, resolve as resolvePath } from "path";
import { MomSettingsManager, syncLogToSessionManager } from "./context.js";
import * as log from "./log.js";
import { createExecutor, type SandboxConfig } from "./sandbox.js";
import type { ChannelInfo, TelegramContext, UserInfo } from "./telegram.js";
import type { ChannelStore } from "./store.js";
import { createMomTools, setUploadFunction } from "./tools/index.js";

const DEFAULT_PROVIDER = "anthropic";
const DEFAULT_MODEL_ID = "claude-sonnet-4-5";
const DEFAULT_THINKING_LEVEL: ThinkingLevel = "off";
const LIVE_PROGRESS_UPDATES = false;

export interface PendingMessage {
	userName: string;
	text: string;
	attachments: { local: string }[];
	timestamp: number;
}

export interface LiveUserMessage {
	userName?: string;
	text: string;
	ts: string;
	attachments: { local: string }[];
}

export interface BusyStatus {
	busyInputMode: "steer" | "followUp";
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	pendingSteering: number;
	pendingFollowUp: number;
}

export interface AgentRunner {
	run(
		ctx: TelegramContext,
		store: ChannelStore,
		pendingMessages?: PendingMessage[],
	): Promise<{ stopReason: string; errorMessage?: string }>;
	enqueueWhileRunning(message: LiveUserMessage): { accepted: boolean; delivery?: "steer" | "followUp" };
	clearPendingMessages(): { steering: number; followUp: number };
	abort(meta?: { reason: "stop" | "cancel"; cutoffMs: number }): void;
	getBusyStatus(): BusyStatus;
	setBusyInputMode(mode: "steer" | "followUp"): BusyStatus;
	setSteeringMode(mode: "all" | "one-at-a-time"): BusyStatus;
	setFollowUpMode(mode: "all" | "one-at-a-time"): BusyStatus;
	getModelStatus(): {
		provider: string;
		modelId: string;
		reasoning: boolean;
		thinkingLevel: string;
		availableThinkingLevels: ThinkingLevel[];
	};
	setModelByPattern(pattern: string): Promise<{ ok: boolean; message: string }>;
	clearModel(): Promise<{ ok: boolean; message: string }>;
	setReasoningLevel(level: string): { ok: boolean; message: string };
	clearReasoningLevel(): { ok: boolean; message: string };
}

async function getProviderApiKey(authStorage: AuthStorage, provider: string): Promise<string> {
	const key = await authStorage.getApiKey(provider);
	if (!key) {
		throw new Error(
			`No API key found for ${provider}. Configure ${join(homedir(), ".pi", "agent", "auth.json")} or set provider env vars.`,
		);
	}
	return key;
}

const IMAGE_MIME_TYPES: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
};

function getImageMimeType(filename: string): string | undefined {
	return IMAGE_MIME_TYPES[filename.toLowerCase().split(".").pop() || ""];
}

function formatTimestamp(timestampMs: number): string {
	const date = Number.isFinite(timestampMs) ? new Date(timestampMs) : new Date();
	const pad = (n: number) => n.toString().padStart(2, "0");
	const offset = -date.getTimezoneOffset();
	const offsetSign = offset >= 0 ? "+" : "-";
	const offsetHours = pad(Math.floor(Math.abs(offset) / 60));
	const offsetMins = pad(Math.abs(offset) % 60);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offsetSign}${offsetHours}:${offsetMins}`;
}

function normalizeTimestampMs(rawTimestamp: string): number {
	const numeric = parseFloat(rawTimestamp);
	if (!Number.isFinite(numeric)) {
		return Date.now();
	}
	if (numeric > 1e12) {
		return Math.floor(numeric);
	}
	return Math.floor(numeric * 1000);
}

function buildUserPromptInput(
	workspacePath: string,
	message: LiveUserMessage,
): { userMessage: string; imageAttachments: ImageContent[] } {
	const timestampMs = normalizeTimestampMs(message.ts);
	let userMessage = `[${formatTimestamp(timestampMs)}] [${message.userName || "unknown"}]: ${message.text}`;

	const imageAttachments: ImageContent[] = [];
	const nonImagePaths: string[] = [];

	for (const attachment of message.attachments || []) {
		const fullPath = `${workspacePath}/${attachment.local}`;
		const mimeType = getImageMimeType(attachment.local);

		if (mimeType && existsSync(fullPath)) {
			try {
				imageAttachments.push({
					type: "image",
					mimeType,
					data: readFileSync(fullPath).toString("base64"),
				});
			} catch {
				nonImagePaths.push(fullPath);
			}
		} else {
			nonImagePaths.push(fullPath);
		}
	}

	if (nonImagePaths.length > 0) {
		userMessage += `\n\n<telegram_attachments>\n${nonImagePaths.join("\n")}\n</telegram_attachments>`;
	}

	return { userMessage, imageAttachments };
}

function getMemory(channelDir: string): string {
	const parts: string[] = [];

	// Read workspace-level memory (shared across all channels)
	const workspaceMemoryPath = join(channelDir, "..", "MEMORY.md");
	if (existsSync(workspaceMemoryPath)) {
		try {
			const content = readFileSync(workspaceMemoryPath, "utf-8").trim();
			if (content) {
				parts.push(`### Global Workspace Memory\n${content}`);
			}
		} catch (error) {
			log.logWarning("Failed to read workspace memory", `${workspaceMemoryPath}: ${error}`);
		}
	}

	// Read channel-specific memory
	const channelMemoryPath = join(channelDir, "MEMORY.md");
	if (existsSync(channelMemoryPath)) {
		try {
			const content = readFileSync(channelMemoryPath, "utf-8").trim();
			if (content) {
				parts.push(`### Channel-Specific Memory\n${content}`);
			}
		} catch (error) {
			log.logWarning("Failed to read channel memory", `${channelMemoryPath}: ${error}`);
		}
	}

	if (parts.length === 0) {
		return "(no working memory yet)";
	}

	return parts.join("\n\n");
}

function loadMomSkills(channelDir: string, workspacePath: string): Skill[] {
	const skillMap = new Map<string, Skill>();

	// channelDir is the host path (e.g., /Users/.../data/C0A34FL8PMH)
	// hostWorkspacePath is the parent directory on host
	// workspacePath is the container path (e.g., /workspace)
	const hostWorkspacePath = join(channelDir, "..");

	// Helper to translate host paths to container paths
	const translatePath = (hostPath: string): string => {
		if (hostPath.startsWith(hostWorkspacePath)) {
			return workspacePath + hostPath.slice(hostWorkspacePath.length);
		}
		return hostPath;
	};

	// Load workspace-level skills (global)
	const workspaceSkillsDir = join(hostWorkspacePath, "skills");
	for (const skill of loadSkillsFromDir({ dir: workspaceSkillsDir, source: "workspace" }).skills) {
		// Translate paths to container paths for system prompt
		skill.filePath = translatePath(skill.filePath);
		skill.baseDir = translatePath(skill.baseDir);
		skillMap.set(skill.name, skill);
	}

	// Load channel-specific skills (override workspace skills on collision)
	const channelSkillsDir = join(channelDir, "skills");
	for (const skill of loadSkillsFromDir({ dir: channelSkillsDir, source: "channel" }).skills) {
		skill.filePath = translatePath(skill.filePath);
		skill.baseDir = translatePath(skill.baseDir);
		skillMap.set(skill.name, skill);
	}

	return Array.from(skillMap.values());
}

function buildSystemPrompt(
	workspacePath: string,
	channelId: string,
	runCwd: string,
	memory: string,
	sandboxConfig: SandboxConfig,
	channels: ChannelInfo[],
	users: UserInfo[],
	skills: Skill[],
): string {
	const channelPath = `${workspacePath}/${channelId}`;
	const isDocker = sandboxConfig.type === "docker";

	// Format channel mappings
	const channelMappings =
		channels.length > 0 ? channels.map((c) => `${c.id}\t#${c.name}`).join("\n") : "(no channels loaded)";

	// Format user mappings
	const userMappings =
		users.length > 0 ? users.map((u) => `${u.id}\t@${u.userName}\t${u.displayName}`).join("\n") : "(no users loaded)";

	const envDescription = isDocker
		? `You are running inside a Docker container (Debian slim).
	- Bash working directory: ${runCwd}
	- Install tools with: apt-get update && apt-get install -y <package>
	- Your changes persist across sessions`
		: `You are running directly on the host machine.
	- Bash working directory: ${runCwd}
	- Be careful with system modifications`;

	return `You are mom, a Telegram bot assistant. Be concise. No emojis.

## Context
- For current date/time, use: date
- You have access to previous conversation context including tool results from prior turns.
- For older history beyond your context, search log.jsonl (contains user messages and your final responses, but not tool results).

## Telegram Formatting
Use plain text unless formatting is necessary.
If you format text, use simple Markdown (\`*bold*\`, \`_italic_\`, \`\`\`code\`\`\`). The transport converts it to Telegram HTML before sending.

## Telegram IDs
Chats: ${channelMappings}

Users: ${userMappings}

When mentioning users, use @username when available.

## Environment
${envDescription}

## Workspace Layout
${workspacePath}/
├── MEMORY.md                    # Global memory (all channels)
├── skills/                      # Global CLI tools you create
└── ${channelId}/                # This channel
    ├── MEMORY.md                # Channel-specific memory
    ├── log.jsonl                # Message history (no tool results)
    ├── attachments/             # User-shared files
    ├── scratch/                 # Suggested persistent working directory when the workspace is writable
    └── skills/                  # Channel-specific tools

## Filesystem Guidance
- Use ${workspacePath} for persistent bot state, memory, skills, attachments, and long-lived project files.
- The active codebase may live somewhere else if the environment made ${workspacePath} read-only or unsuitable for cloning. Common temporary locations include \`/tmp/*\`.
- If the user says a repo was cloned to a non-workspace path, treat that path as authoritative and work there instead of forcing everything back under ${workspacePath}.
- Treat temporary locations such as \`/tmp\` as ephemeral unless the user asks you to copy results into persistent storage.

## Skills (Custom CLI Tools)
You can create reusable CLI tools for recurring tasks (email, APIs, data processing, etc.).

### Creating Skills
Store in \`${workspacePath}/skills/<name>/\` (global) or \`${channelPath}/skills/<name>/\` (channel-specific).
Each skill directory needs a \`SKILL.md\` with YAML frontmatter:

\`\`\`markdown
---
name: skill-name
description: Short description of what this skill does
---

# Skill Name

Usage instructions, examples, etc.
Scripts are in: {baseDir}/
\`\`\`

\`name\` and \`description\` are required. Use \`{baseDir}\` as placeholder for the skill's directory path.

### Available Skills
${skills.length > 0 ? formatSkillsForPrompt(skills) : "(no skills installed yet)"}

## Events
You can schedule events that wake you up at specific times or when external things happen. Events are JSON files in \`${workspacePath}/events/\`.

### Event Types

**Immediate** - Triggers as soon as harness sees the file. Use in scripts/webhooks to signal external events.
\`\`\`json
{"type": "immediate", "channelId": "${channelId}", "text": "New GitHub issue opened"}
\`\`\`

**One-shot** - Triggers once at a specific time. Use for reminders.
\`\`\`json
{"type": "one-shot", "channelId": "${channelId}", "text": "Remind Mario about dentist", "at": "2025-12-15T09:00:00+01:00"}
\`\`\`

**Periodic** - Triggers on a cron schedule. Use for recurring tasks.
\`\`\`json
{"type": "periodic", "channelId": "${channelId}", "text": "Check inbox and summarize", "schedule": "0 9 * * 1-5", "timezone": "${Intl.DateTimeFormat().resolvedOptions().timeZone}"}
\`\`\`

### Cron Format
\`minute hour day-of-month month day-of-week\`
- \`0 9 * * *\` = daily at 9:00
- \`0 9 * * 1-5\` = weekdays at 9:00
- \`30 14 * * 1\` = Mondays at 14:30
- \`0 0 1 * *\` = first of each month at midnight

### Timezones
All \`at\` timestamps must include offset (e.g., \`+01:00\`). Periodic events use IANA timezone names. The harness runs in ${Intl.DateTimeFormat().resolvedOptions().timeZone}. When users mention times without timezone, assume ${Intl.DateTimeFormat().resolvedOptions().timeZone}.

### Creating Events
Use unique filenames to avoid overwriting existing events. Include a timestamp or random suffix:
\`\`\`bash
cat > ${workspacePath}/events/dentist-reminder-$(date +%s).json << 'EOF'
{"type": "one-shot", "channelId": "${channelId}", "text": "Dentist tomorrow", "at": "2025-12-14T09:00:00+01:00"}
EOF
\`\`\`
Or check if file exists first before creating.

### Managing Events
- List: \`ls ${workspacePath}/events/\`
- View: \`cat ${workspacePath}/events/foo.json\`
- Delete/cancel: \`rm ${workspacePath}/events/foo.json\`

### When Events Trigger
You receive a message like:
\`\`\`
[EVENT:dentist-reminder.json:one-shot:2025-12-14T09:00:00+01:00] Dentist tomorrow
\`\`\`
Immediate and one-shot events auto-delete after triggering. Periodic events persist until you delete them.

### Silent Completion
For periodic events where there's nothing to report, respond with just \`[SILENT]\` (no other text). This deletes the status message and posts nothing to Telegram. Use this to avoid spamming the chat when periodic checks find nothing actionable.

### Debouncing
When writing programs that create immediate events (email watchers, webhook handlers, etc.), always debounce. If 50 emails arrive in a minute, don't create 50 immediate events. Instead collect events over a window and create ONE immediate event summarizing what happened, or just signal "new activity, check inbox" rather than per-item events. Or simpler: use a periodic event to check for new items every N minutes instead of immediate events.

### Limits
Maximum 5 events can be queued. Don't create excessive immediate or periodic events.

## Memory
Write to MEMORY.md files to persist context across conversations.
- Global (${workspacePath}/MEMORY.md): skills, preferences, project info
- Channel (${channelPath}/MEMORY.md): channel-specific decisions, ongoing work
Update when you learn something important or when asked to remember something.

### Current Memory
${memory}

## System Configuration Log
Maintain ${workspacePath}/SYSTEM.md to log all environment modifications:
- Installed packages (apt-get install, npm install, pip install)
- Installed packages (apt-get install, npm install, uv pip install)
- Environment variables set
- Config files modified (~/.gitconfig, cron jobs, etc.)
- Skill dependencies installed

Update this file whenever you modify the environment. On fresh container, read it first to restore your setup.

## Log Queries (for older history)
Format: \`{"date":"...","ts":"...","user":"...","userName":"...","text":"...","isBot":false}\`
The log contains user messages and your final responses (not tool calls/results).
${isDocker ? "Install jq: apt-get update && apt-get install -y jq" : ""}

\`\`\`bash
# Recent messages
tail -30 log.jsonl | jq -c '{date: .date[0:19], user: (.userName // .user), text}'

# Search for specific topic
grep -i "topic" log.jsonl | jq -c '{date: .date[0:19], user: (.userName // .user), text}'

# Messages from specific user
grep '"userName":"mario"' log.jsonl | tail -20 | jq -c '{date: .date[0:19], text}'
\`\`\`

## Tools
- bash: Run shell commands (primary tool). Install packages as needed.
- read: Read files
- write: Create/overwrite files
- edit: Surgical file edits
- attach: Share files to Telegram

Each tool requires a "label" parameter (shown to user).
`;
}

function truncate(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	return `${text.substring(0, maxLen - 3)}...`;
}

function updateIndexedStreamPart(parts: Map<number, string>, index: number, value: string, mode: "set" | "append"): void {
	const current = parts.get(index) || "";
	parts.set(index, mode === "append" ? current + value : value);
}

function joinIndexedStreamParts(parts: Map<number, string>): string {
	return Array.from(parts.entries())
		.sort((a, b) => a[0] - b[0])
		.map((entry) => entry[1])
		.join("");
}

function formatStreamingPreview(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	return `${text.substring(0, maxLen)}\n\n…stream preview truncated, full response follows.`;
}

function extractToolResultText(result: unknown): string {
	if (typeof result === "string") {
		return result;
	}

	if (
		result &&
		typeof result === "object" &&
		"content" in result &&
		Array.isArray((result as { content: unknown }).content)
	) {
		const content = (result as { content: Array<{ type: string; text?: string }> }).content;
		const textParts: string[] = [];
		for (const part of content) {
			if (part.type === "text" && part.text) {
				textParts.push(part.text);
			}
		}
		if (textParts.length > 0) {
			return textParts.join("\n");
		}
	}

	return JSON.stringify(result);
}

function formatToolArgsForTelegram(_toolName: string, args: Record<string, unknown>): string {
	const lines: string[] = [];

	for (const [key, value] of Object.entries(args)) {
		if (key === "label") continue;

		if (key === "path" && typeof value === "string") {
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			if (offset !== undefined && limit !== undefined) {
				lines.push(`${value}:${offset}-${offset + limit}`);
			} else {
				lines.push(value);
			}
			continue;
		}

		if (key === "offset" || key === "limit") continue;

		if (typeof value === "string") {
			lines.push(value);
		} else {
			lines.push(JSON.stringify(value));
		}
	}

	return lines.join("\n");
}

function resolveModelFromPattern(pattern: string, modelRegistry: ModelRegistry): {
	provider?: string;
	modelId?: string;
	error?: string;
} {
	const trimmed = pattern.trim();
	if (!trimmed) {
		return { error: "Model pattern is empty. Use provider/model format." };
	}

	const allModels = modelRegistry.getAll();
	if (allModels.length === 0) {
		return { error: "No models available in registry." };
	}

	const slash = trimmed.indexOf("/");
	if (slash !== -1) {
		const provider = trimmed.slice(0, slash).trim();
		const modelId = trimmed.slice(slash + 1).trim();
		if (!provider || !modelId) {
			return { error: "Use /model set provider/model" };
		}
		const match = allModels.find(
			(m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === modelId.toLowerCase(),
		);
		if (!match) {
			return { error: `Unknown model '${provider}/${modelId}'.` };
		}
		return { provider: match.provider, modelId: match.id };
	}

	const idMatches = allModels.filter((m) => m.id.toLowerCase() === trimmed.toLowerCase());
	if (idMatches.length === 1) {
		return { provider: idMatches[0].provider, modelId: idMatches[0].id };
	}
	if (idMatches.length > 1) {
		const choices = idMatches.map((m) => `${m.provider}/${m.id}`).join(", ");
		return { error: `Model id '${trimmed}' is ambiguous. Use one of: ${choices}` };
	}

	return { error: `Unknown model '${trimmed}'. Use provider/model format.` };
}

function getInitialModelFromSettings(settingsManager: MomSettingsManager, modelRegistry: ModelRegistry) {
	const configuredProvider = settingsManager.getDefaultProvider();
	const configuredModel = settingsManager.getDefaultModel();
	if (configuredProvider && configuredModel) {
		const configured = modelRegistry.find(configuredProvider, configuredModel);
		if (configured) {
			return configured;
		}
	}

	const fallback = modelRegistry.find(DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
	if (fallback) return fallback;

	return getModel(DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
}

function getAvailableThinkingLevels(reasoning: boolean): ThinkingLevel[] {
	return reasoning ? ["off", "minimal", "low", "medium", "high"] : ["off"];
}

// Cache runners per channel
const channelRunners = new Map<string, AgentRunner>();

/**
 * Get or create an AgentRunner for a channel.
 * Runners are cached - one per channel, persistent across messages.
 */
export function getOrCreateRunner(sandboxConfig: SandboxConfig, channelId: string, channelDir: string): AgentRunner {
	const existing = channelRunners.get(channelId);
	if (existing) return existing;

	const runner = createRunner(sandboxConfig, channelId, channelDir);
	channelRunners.set(channelId, runner);
	return runner;
}

/**
 * Create a new AgentRunner for a channel.
 * Sets up the session and subscribes to events once.
 */
function createRunner(sandboxConfig: SandboxConfig, channelId: string, channelDir: string): AgentRunner {
	const hostWorkspacePath = channelDir.replace(`/${channelId}`, "");
	const hostRunCwd = join(channelDir, "scratch");
	const defaultRunCwd = sandboxConfig.type === "docker" ? "/tmp" : hostRunCwd;

	if (!existsSync(hostRunCwd)) {
		mkdirSync(hostRunCwd, { recursive: true });
	}

	const executor = createExecutor(sandboxConfig, defaultRunCwd);
	const workspacePath = executor.getWorkspacePath(hostWorkspacePath);
	const runCwd = defaultRunCwd;

	// Create tools
	const tools = createMomTools(executor);

	// Initial system prompt (will be updated each run with fresh memory/channels/users/skills)
	const memory = getMemory(channelDir);
	const skills = loadMomSkills(channelDir, workspacePath);
	const systemPrompt = buildSystemPrompt(workspacePath, channelId, runCwd, memory, sandboxConfig, [], [], skills);

	// Create session manager and settings manager
	// Use a fixed context.jsonl file per channel (not timestamped like coding-agent)
	const contextFile = join(channelDir, "context.jsonl");
	const sessionManager = SessionManager.open(contextFile, channelDir);
	const settingsManager = new MomSettingsManager(join(channelDir, ".."));

	// Create AuthStorage and ModelRegistry
	// Use pi's standard auth location (~/.pi/agent/auth.json)
	const authStorage = AuthStorage.create();
	const modelRegistry = new ModelRegistry(authStorage);

	const initialModel = getInitialModelFromSettings(settingsManager, modelRegistry);
	const configuredThinkingLevel = settingsManager.getDefaultThinkingLevel() as ThinkingLevel;
	const allowedInitialThinking = getAvailableThinkingLevels(!!initialModel.reasoning);
	const initialThinkingLevel = allowedInitialThinking.includes(configuredThinkingLevel)
		? configuredThinkingLevel
		: DEFAULT_THINKING_LEVEL;

	// Create agent
	const agent = new Agent({
		initialState: {
			systemPrompt,
			model: initialModel,
			thinkingLevel: initialThinkingLevel,
			tools,
		},
		convertToLlm,
		getApiKey: async (provider) => getProviderApiKey(authStorage, provider),
	});

	// Load existing messages
	const loadedSession = sessionManager.buildSessionContext();
	if (loadedSession.messages.length > 0) {
		agent.replaceMessages(loadedSession.messages);
		log.logInfo(`[${channelId}] Loaded ${loadedSession.messages.length} messages from context.jsonl`);
	}

	const resourceLoader: ResourceLoader = {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => systemPrompt,
		getAppendSystemPrompt: () => [],
		getPathMetadata: () => new Map(),
		extendResources: () => {},
		reload: async () => {},
	};

	const baseToolsOverride = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

	// Create AgentSession wrapper
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager: settingsManager as any,
		cwd: runCwd,
		modelRegistry,
		resourceLoader,
		baseToolsOverride,
	});

	session.setSteeringMode(settingsManager.getSteeringMode());
	session.setFollowUpMode(settingsManager.getFollowUpMode());

	const buildBusyStatus = (): BusyStatus => ({
		busyInputMode: settingsManager.getBusyInputMode(),
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		pendingSteering: session.getSteeringMessages().length,
		pendingFollowUp: session.getFollowUpMessages().length,
	});

	// Mutable per-run state - event handler references this
	const runState = {
		ctx: null as TelegramContext | null,
		logCtx: null as { channelId: string; userName?: string; channelName?: string } | null,
		queue: null as {
			enqueue(fn: () => Promise<void>, errorContext: string): void;
			enqueueMessage(text: string, target: "main" | "thread", errorContext: string, doLog?: boolean): void;
		} | null,
		streaming: false,
		steerQueue: Promise.resolve(),
		pendingTools: new Map<string, { toolName: string; args: unknown; startTime: number }>(),
		totalUsage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
			stopReason: "stop",
			errorMessage: undefined as string | undefined,
			abortMeta: undefined as { reason: "stop" | "cancel"; cutoffMs: number } | undefined,
			streamTextParts: new Map<number, string>(),
			streamLastPreview: "",
			streamLastEditAt: 0,
		};

	// Subscribe to events ONCE
	session.subscribe(async (event) => {
		// Skip if no active run
		if (!runState.ctx || !runState.logCtx || !runState.queue) return;

		const { ctx, logCtx, queue, pendingTools } = runState;

		if (event.type === "tool_execution_start") {
			const agentEvent = event as AgentEvent & { type: "tool_execution_start" };
			const args = agentEvent.args as { label?: string };
			const label = args.label || agentEvent.toolName;

			pendingTools.set(agentEvent.toolCallId, {
				toolName: agentEvent.toolName,
				args: agentEvent.args,
				startTime: Date.now(),
			});

			log.logToolStart(logCtx, agentEvent.toolName, label, agentEvent.args as Record<string, unknown>);
			if (LIVE_PROGRESS_UPDATES) {
				queue.enqueue(() => ctx.respond(`→ ${label}`, false), "tool label");
			}
		} else if (event.type === "tool_execution_end") {
			const agentEvent = event as AgentEvent & { type: "tool_execution_end" };
			const resultStr = extractToolResultText(agentEvent.result);
			const pending = pendingTools.get(agentEvent.toolCallId);
			pendingTools.delete(agentEvent.toolCallId);

			const durationMs = pending ? Date.now() - pending.startTime : 0;

			if (agentEvent.isError) {
				log.logToolError(logCtx, agentEvent.toolName, durationMs, resultStr);
			} else {
				log.logToolSuccess(logCtx, agentEvent.toolName, durationMs, resultStr);
			}

			if (agentEvent.isError && LIVE_PROGRESS_UPDATES) {
				queue.enqueue(() => ctx.respond(`Error: ${truncate(resultStr, 200)}`, false), "tool error");
			}
			} else if (event.type === "message_start") {
				const agentEvent = event as AgentEvent & { type: "message_start" };
				if (agentEvent.message.role === "assistant") {
					runState.streamTextParts.clear();
					runState.streamLastPreview = "";
					runState.streamLastEditAt = 0;
					log.logResponseStart(logCtx);
				}
			} else if (event.type === "message_update") {
				if (!LIVE_PROGRESS_UPDATES) {
					return;
				}
				const agentEvent = event as AgentEvent & { type: "message_update" };
				if (agentEvent.message.role === "assistant") {
					const messageEvent = agentEvent.assistantMessageEvent;
					if (messageEvent.type === "text_start") {
						updateIndexedStreamPart(runState.streamTextParts, messageEvent.contentIndex, "", "set");
					} else if (messageEvent.type === "text_delta") {
						updateIndexedStreamPart(runState.streamTextParts, messageEvent.contentIndex, messageEvent.delta, "append");
					} else if (messageEvent.type === "text_end") {
						updateIndexedStreamPart(runState.streamTextParts, messageEvent.contentIndex, messageEvent.content, "set");
					}

					if (
						messageEvent.type === "text_start" ||
						messageEvent.type === "text_delta" ||
						messageEvent.type === "text_end"
					) {
						const streamText = joinIndexedStreamParts(runState.streamTextParts);
						if (streamText.trim()) {
							const preview = formatStreamingPreview(streamText, STREAM_PREVIEW_MAX_LENGTH);
							const now = Date.now();
							const deltaChars = Math.max(0, preview.length - runState.streamLastPreview.length);
							const forceFlush = messageEvent.type === "text_end";
							const firstFlush = runState.streamLastPreview.length === 0;
							const intervalPassed = now - runState.streamLastEditAt >= STREAM_EDIT_INTERVAL_MS;
							const changedEnough = deltaChars >= STREAM_MIN_CHARS_DELTA;
							if (
								preview !== runState.streamLastPreview &&
								(forceFlush || firstFlush || intervalPassed || changedEnough)
							) {
								runState.streamLastPreview = preview;
								runState.streamLastEditAt = now;
								queue.enqueue(() => ctx.replaceMessage(preview), "stream update");
							}
						}
					}
				}
			} else if (event.type === "message_end") {
				const agentEvent = event as AgentEvent & { type: "message_end" };
				if (agentEvent.message.role === "assistant") {
				const assistantMsg = agentEvent.message as any;

				if (assistantMsg.stopReason) {
					runState.stopReason = assistantMsg.stopReason;
				}
				if (assistantMsg.errorMessage) {
					runState.errorMessage = assistantMsg.errorMessage;
				}

				if (assistantMsg.usage) {
					runState.totalUsage.input += assistantMsg.usage.input;
					runState.totalUsage.output += assistantMsg.usage.output;
					runState.totalUsage.cacheRead += assistantMsg.usage.cacheRead;
					runState.totalUsage.cacheWrite += assistantMsg.usage.cacheWrite;
					runState.totalUsage.cost.input += assistantMsg.usage.cost.input;
					runState.totalUsage.cost.output += assistantMsg.usage.cost.output;
					runState.totalUsage.cost.cacheRead += assistantMsg.usage.cost.cacheRead;
					runState.totalUsage.cost.cacheWrite += assistantMsg.usage.cost.cacheWrite;
					runState.totalUsage.cost.total += assistantMsg.usage.cost.total;
				}

				const content = agentEvent.message.content;
				const thinkingParts: string[] = [];
				const textParts: string[] = [];
				for (const part of content) {
					if (part.type === "thinking") {
						thinkingParts.push((part as any).thinking);
					} else if (part.type === "text") {
						textParts.push((part as any).text);
					}
				}

				const text = textParts.join("\n");

					for (const thinking of thinkingParts) {
						log.logThinking(logCtx, thinking);
						const trace = truncate(thinking.trim(), 2200);
						if (trace && LIVE_PROGRESS_UPDATES) {
							queue.enqueue(() => ctx.respondInThread(`Thinking trace:\n${trace}`), "thinking trace");
						}
					}

					if (text.trim()) {
						log.logResponse(logCtx, text);
						// Final response is still posted at end of run as the authoritative final text.
					}
				}
		} else if (event.type === "auto_compaction_start") {
			log.logInfo(`Auto-compaction started (reason: ${(event as any).reason})`);
			if (LIVE_PROGRESS_UPDATES) {
				queue.enqueue(() => ctx.respond("Compacting context...", false), "compaction start");
			}
		} else if (event.type === "auto_compaction_end") {
			const compEvent = event as any;
			if (compEvent.result) {
				log.logInfo(`Auto-compaction complete: ${compEvent.result.tokensBefore} tokens compacted`);
			} else if (compEvent.aborted) {
				log.logInfo("Auto-compaction aborted");
			}
		} else if (event.type === "auto_retry_start") {
			const retryEvent = event as any;
			log.logWarning(`Retrying (${retryEvent.attempt}/${retryEvent.maxAttempts})`, retryEvent.errorMessage);
			if (LIVE_PROGRESS_UPDATES) {
				queue.enqueue(
					() => ctx.respond(`Retrying (${retryEvent.attempt}/${retryEvent.maxAttempts})...`, false),
					"retry",
				);
			}
		}
	});

		// Telegram message limit (~4096 chars, keep safety headroom)
		const TELEGRAM_MAX_LENGTH = 3900;
		const STREAM_PREVIEW_MAX_LENGTH = 3600;
		const STREAM_EDIT_INTERVAL_MS = 140;
		const STREAM_MIN_CHARS_DELTA = 8;
		const splitForTelegram = (text: string): string[] => {
			if (text.length <= TELEGRAM_MAX_LENGTH) return [text];
			const parts: string[] = [];
		let remaining = text;
		let partNum = 1;
		while (remaining.length > 0) {
			const chunk = remaining.substring(0, TELEGRAM_MAX_LENGTH - 50);
			remaining = remaining.substring(TELEGRAM_MAX_LENGTH - 50);
			const suffix = remaining.length > 0 ? `\n(continued ${partNum}...)` : "";
			parts.push(chunk + suffix);
			partNum++;
		}
		return parts;
	};

	return {
		async run(
			ctx: TelegramContext,
			_store: ChannelStore,
			_pendingMessages?: PendingMessage[],
		): Promise<{ stopReason: string; errorMessage?: string }> {
			// Ensure channel directory exists
			await mkdir(channelDir, { recursive: true });

			// Sync messages from log.jsonl that arrived while we were offline or busy
			// Exclude the current message (it will be added via prompt())
			const syncedCount = syncLogToSessionManager(sessionManager, channelDir, ctx.message.ts);
			if (syncedCount > 0) {
				log.logInfo(`[${channelId}] Synced ${syncedCount} messages from log.jsonl`);
			}

			// Reload messages from context.jsonl
			// This picks up any messages synced above
			const reloadedSession = sessionManager.buildSessionContext();
			if (reloadedSession.messages.length > 0) {
				agent.replaceMessages(reloadedSession.messages);
				log.logInfo(`[${channelId}] Reloaded ${reloadedSession.messages.length} messages from context`);
			}

			// Update system prompt with fresh memory, channel/user info, and skills
			const memory = getMemory(channelDir);
			const skills = loadMomSkills(channelDir, workspacePath);
			const systemPrompt = buildSystemPrompt(
				workspacePath,
				channelId,
				runCwd,
				memory,
				sandboxConfig,
				ctx.channels,
				ctx.users,
				skills,
			);
			session.agent.setSystemPrompt(systemPrompt);

			// Set up file upload function
			setUploadFunction(async (filePath: string, title?: string) => {
				const resolvedPath = resolveExecutionPath(filePath, runCwd);
				const resolvedUpload = await resolveUploadHostPath(
					resolvedPath,
					sandboxConfig,
					channelDir,
					workspacePath,
					channelId,
				);
				try {
					await ctx.uploadFile(resolvedUpload.hostPath, title);
				} finally {
					await resolvedUpload.cleanup();
				}
			});

			// Reset per-run state
			runState.ctx = ctx;
			runState.logCtx = {
				channelId: ctx.message.channel,
				userName: ctx.message.userName,
				channelName: ctx.channelName,
			};
			runState.pendingTools.clear();
			runState.totalUsage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
				runState.stopReason = "stop";
				runState.errorMessage = undefined;
				runState.abortMeta = undefined;
				runState.streaming = false;
				runState.steerQueue = Promise.resolve();
				runState.streamTextParts.clear();
				runState.streamLastPreview = "";
				runState.streamLastEditAt = 0;

			// Create queue for this run
			let queueChain = Promise.resolve();
			runState.queue = {
				enqueue(fn: () => Promise<void>, errorContext: string): void {
					queueChain = queueChain.then(async () => {
						try {
							await fn();
						} catch (err) {
							const errMsg = err instanceof Error ? err.message : String(err);
							log.logWarning(`Telegram API error (${errorContext})`, errMsg);
							try {
								await ctx.respondInThread(`Error: ${errMsg}`);
							} catch {
								// Ignore
							}
						}
					});
				},
				enqueueMessage(text: string, target: "main" | "thread", errorContext: string, doLog = true): void {
					const parts = splitForTelegram(text);
					for (const part of parts) {
						this.enqueue(
							() => (target === "main" ? ctx.respond(part, doLog) : ctx.respondInThread(part)),
							errorContext,
						);
					}
				},
			};

			// Log context info
			log.logInfo(`Context sizes - system: ${systemPrompt.length} chars, memory: ${memory.length} chars`);
			log.logInfo(`Channels: ${ctx.channels.length}, Users: ${ctx.users.length}`);

			const promptInput = buildUserPromptInput(workspacePath, {
				userName: ctx.message.userName,
				text: ctx.message.text,
				ts: ctx.message.ts,
				attachments: ctx.message.attachments || [],
			});

			// Debug: write context to last_prompt.jsonl
			const debugContext = {
				systemPrompt,
				messages: session.messages,
				newUserMessage: promptInput.userMessage,
				imageAttachmentCount: promptInput.imageAttachments.length,
			};
			await writeFile(join(channelDir, "last_prompt.jsonl"), JSON.stringify(debugContext, null, 2));

			runState.streaming = true;
			try {
				await session.prompt(
					promptInput.userMessage,
					promptInput.imageAttachments.length > 0 ? { images: promptInput.imageAttachments } : undefined,
				);
			} finally {
				runState.streaming = false;
			}

			await runState.steerQueue;

			// Wait for queued messages
			await queueChain;

			// Handle error case - update main message and post error to thread
			if (runState.stopReason === "error" && runState.errorMessage) {
				try {
					await ctx.replaceMessage("Sorry, something went wrong");
					await ctx.respondInThread(`Error: ${runState.errorMessage}`);
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					log.logWarning("Failed to post error message", errMsg);
				}
			} else if (!(runState.stopReason === "aborted" && runState.abortMeta)) {
				// Final message update
				const messages = session.messages;
				const lastAssistant = messages.filter((m) => m.role === "assistant").pop();
				const finalText =
					lastAssistant?.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n") || "";

				// Check for [SILENT] marker - delete message and thread instead of posting
				if (finalText.trim() === "[SILENT]" || finalText.trim().startsWith("[SILENT]")) {
					try {
						await ctx.deleteMessage();
						log.logInfo("Silent response - deleted message and thread");
					} catch (err) {
						const errMsg = err instanceof Error ? err.message : String(err);
						log.logWarning("Failed to delete message for silent response", errMsg);
					}
				} else if (finalText.trim()) {
					try {
						if (finalText.length > TELEGRAM_MAX_LENGTH) {
							const chunks = splitForTelegram(finalText);
							await ctx.replaceMessage(chunks[0]);
							for (let i = 1; i < chunks.length; i++) {
								await ctx.respondInThread(chunks[i]);
							}
						} else {
							await ctx.replaceMessage(finalText);
						}
					} catch (err) {
						const errMsg = err instanceof Error ? err.message : String(err);
						log.logWarning("Failed to replace message with final text", errMsg);
					}
				}
			}

			// Log usage summary with context info (console only, do not send extra Telegram reply)
			if (runState.totalUsage.cost.total > 0) {
				const messages = session.messages;
				const lastAssistantMessage = messages
					.slice()
					.reverse()
					.find((m) => m.role === "assistant" && (m as any).stopReason !== "aborted") as any;

				const contextTokens = lastAssistantMessage
					? lastAssistantMessage.usage.input +
						lastAssistantMessage.usage.output +
						lastAssistantMessage.usage.cacheRead +
						lastAssistantMessage.usage.cacheWrite
					: 0;
				const contextWindow = session.model?.contextWindow || 200000;
				log.logUsageSummary(runState.logCtx!, runState.totalUsage, contextTokens, contextWindow);
			}

			// Clear run state
			runState.ctx = null;
			runState.logCtx = null;
				runState.queue = null;
				runState.streaming = false;
				runState.abortMeta = undefined;
				runState.streamTextParts.clear();
				runState.streamLastPreview = "";
				runState.streamLastEditAt = 0;

			return { stopReason: runState.stopReason, errorMessage: runState.errorMessage };
		},

		enqueueWhileRunning(message: LiveUserMessage): { accepted: boolean; delivery?: "steer" | "followUp" } {
			if (!runState.ctx || !runState.streaming) {
				return { accepted: false };
			}

			const promptInput = buildUserPromptInput(workspacePath, message);
			const delivery = settingsManager.getBusyInputMode();
			log.logInfo(`[${channelId}] Queueing ${delivery} message for active run: ${truncate(message.text, 80)}`);

			runState.steerQueue = runState.steerQueue
				.then(() =>
					session.prompt(promptInput.userMessage, {
						streamingBehavior: delivery,
						...(promptInput.imageAttachments.length > 0 ? { images: promptInput.imageAttachments } : {}),
					}),
				)
				.catch((err) => {
					const errMsg = err instanceof Error ? err.message : String(err);
					log.logWarning(`[${channelId}] Failed to queue ${delivery} message`, errMsg);
				});

			return { accepted: true, delivery };
		},

		clearPendingMessages(): { steering: number; followUp: number } {
			const cleared = session.clearQueue();
			runState.steerQueue = Promise.resolve();
			return { steering: cleared.steering.length, followUp: cleared.followUp.length };
		},

		abort(meta?: { reason: "stop" | "cancel"; cutoffMs: number }): void {
			runState.abortMeta = meta;
			session.abort();
		},

		getBusyStatus(): BusyStatus {
			return buildBusyStatus();
		},

		setBusyInputMode(mode: "steer" | "followUp"): BusyStatus {
			settingsManager.setBusyInputMode(mode);
			return buildBusyStatus();
		},

		setSteeringMode(mode: "all" | "one-at-a-time"): BusyStatus {
			session.setSteeringMode(mode);
			return buildBusyStatus();
		},

		setFollowUpMode(mode: "all" | "one-at-a-time"): BusyStatus {
			session.setFollowUpMode(mode);
			return buildBusyStatus();
		},

		getModelStatus() {
			const current = session.model;
			const availableThinkingLevels = getAvailableThinkingLevels(!!current?.reasoning);
			return {
				provider: current?.provider || DEFAULT_PROVIDER,
				modelId: current?.id || DEFAULT_MODEL_ID,
				reasoning: !!current?.reasoning,
				thinkingLevel: session.thinkingLevel,
				availableThinkingLevels,
			};
		},

		async setModelByPattern(pattern: string): Promise<{ ok: boolean; message: string }> {
			const resolved = resolveModelFromPattern(pattern, modelRegistry);
			if (resolved.error || !resolved.provider || !resolved.modelId) {
				return { ok: false, message: resolved.error || "Invalid model pattern" };
			}

			const target = modelRegistry.find(resolved.provider, resolved.modelId);
			if (!target) {
				return { ok: false, message: `Unknown model '${resolved.provider}/${resolved.modelId}'` };
			}

			try {
				await session.setModel(target);
				return {
					ok: true,
					message: `Model set to ${target.provider}/${target.id}${target.reasoning ? "" : " (reasoning unavailable)"}`,
				};
			} catch (err) {
				return {
					ok: false,
					message: err instanceof Error ? err.message : String(err),
				};
			}
		},

		async clearModel(): Promise<{ ok: boolean; message: string }> {
			const fallback = modelRegistry.find(DEFAULT_PROVIDER, DEFAULT_MODEL_ID) || getModel(DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
			try {
				await session.setModel(fallback);
				session.setThinkingLevel(DEFAULT_THINKING_LEVEL);
				return { ok: true, message: `Model reset to ${fallback.provider}/${fallback.id}` };
			} catch (err) {
				return {
					ok: false,
					message: err instanceof Error ? err.message : String(err),
				};
			}
		},

		setReasoningLevel(level: string): { ok: boolean; message: string } {
			const normalized = level.trim().toLowerCase() as ThinkingLevel;
			const available = getAvailableThinkingLevels(!!session.model?.reasoning);
			if (!available.includes(normalized)) {
				return {
					ok: false,
					message: `Unknown reasoning level '${level}'. Available: ${available.join(", ")}`,
				};
			}
			session.setThinkingLevel(normalized);
			return { ok: true, message: `Reasoning level set to ${normalized}` };
		},

		clearReasoningLevel(): { ok: boolean; message: string } {
			session.setThinkingLevel("off");
			return { ok: true, message: "Reasoning level reset to off" };
		},
	};
}

function resolveExecutionPath(path: string, runCwd: string): string {
	if (isAbsolute(path)) return path;
	return resolvePath(runCwd, path);
}

interface ResolvedUploadPath {
	hostPath: string;
	cleanup: () => Promise<void>;
}

async function resolveUploadHostPath(
	executionPath: string,
	sandboxConfig: SandboxConfig,
	channelDir: string,
	workspacePath: string,
	channelId: string,
): Promise<ResolvedUploadPath> {
	if (sandboxConfig.type !== "docker") {
		return { hostPath: executionPath, cleanup: async () => {} };
	}

	if (executionPath.startsWith("/workspace/")) {
		const hostPath = translateToHostPath(executionPath, channelDir, workspacePath, channelId);
		if (!existsSync(hostPath)) {
			throw new Error(`File not found: ${executionPath}`);
		}
		return { hostPath, cleanup: async () => {} };
	}

	return copyFromDockerContainer(sandboxConfig.container, executionPath);
}

async function copyFromDockerContainer(container: string, containerPath: string): Promise<ResolvedUploadPath> {
	const tempDir = await mkdtemp(join(tmpdir(), "mom-attach-"));
	const fileName = basename(containerPath) || "attachment";
	const hostPath = join(tempDir, fileName);

	try {
		await execLocalCommand("docker", ["cp", `${container}:${containerPath}`, hostPath]);
	} catch (error) {
		await rm(tempDir, { recursive: true, force: true });
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Unable to attach '${containerPath}' from Docker container '${container}': ${message}`);
	}

	return {
		hostPath,
		cleanup: async () => {
			await rm(tempDir, { recursive: true, force: true });
		},
	};
}

function execLocalCommand(command: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", (err) => reject(err));
		child.on("close", (code) => {
			if (code === 0) {
				resolve();
				return;
			}
			reject(new Error(stderr.trim() || `Command failed with code ${code}`));
		});
	});
}

/**
 * Translate container path back to host path for file operations
 */
function translateToHostPath(
	containerPath: string,
	channelDir: string,
	workspacePath: string,
	channelId: string,
): string {
	if (workspacePath === "/workspace") {
		const prefix = `/workspace/${channelId}/`;
		if (containerPath.startsWith(prefix)) {
			return join(channelDir, containerPath.slice(prefix.length));
		}
		if (containerPath.startsWith("/workspace/")) {
			return join(channelDir, "..", containerPath.slice("/workspace/".length));
		}
	}
	return containerPath;
}
