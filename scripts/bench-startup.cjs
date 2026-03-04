#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const ITERS = Number(process.env.BENCH_ITERS || 20);
const WARMUP = Number(process.env.BENCH_WARMUP || 3);
const POLL_MS = Number(process.env.BENCH_POLL_MS || 5);

const SNAPSHOT_BLOB = path.resolve(process.cwd(), ".snapshots", "mom.blob");

function nowMs() {
	return Number(process.hrtime.bigint() / 1000000n);
}

function mean(arr) {
	return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function percentile(arr, p) {
	const sorted = [...arr].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
	return sorted[idx];
}

function median(arr) {
	return percentile(arr, 50);
}

function formatMs(v) {
	return `${v.toFixed(1)}ms`;
}

function formatRssKb(kb) {
	return `${(kb / 1024).toFixed(1)}MB`;
}

function readRssKb(pid) {
	try {
		const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
		const line = status.split("\n").find((l) => l.startsWith("VmRSS:"));
		if (!line) return 0;
		const m = line.match(/VmRSS:\s+(\d+)\s+kB/);
		return m ? Number(m[1]) : 0;
	} catch {
		return 0;
	}
}

async function runOne(mode) {
	const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), `mom-bench-${mode}-`));
	const args =
		mode === "snapshot"
			? ["--snapshot-blob", SNAPSHOT_BLOB, "--", dataDir]
			: ["dist/main.js", dataDir];

	const start = nowMs();
	const child = spawn("node", args, {
		cwd: process.cwd(),
		env: {
			...process.env,
			MOM_TELEGRAM_BOT_TOKEN: "123:bad",
			MOM_TELEGRAM_REPLAY_PENDING: "false",
		},
		stdio: "ignore",
	});

	let peakRssKb = 0;
	const timer = setInterval(() => {
		const rssKb = readRssKb(child.pid);
		if (rssKb > peakRssKb) peakRssKb = rssKb;
	}, POLL_MS);

	const result = await new Promise((resolve) => {
		child.on("close", (code, signal) => {
			clearInterval(timer);
			const rssKb = readRssKb(child.pid);
			if (rssKb > peakRssKb) peakRssKb = rssKb;
			resolve({ code, signal });
		});
	});

	const durationMs = nowMs() - start;
	await fsp.rm(dataDir, { recursive: true, force: true });

	return { durationMs, peakRssKb, code: result.code, signal: result.signal };
}

async function runMode(mode) {
	const warmups = [];
	for (let i = 0; i < WARMUP; i++) {
		warmups.push(await runOne(mode));
	}

	const runs = [];
	for (let i = 0; i < ITERS; i++) {
		runs.push(await runOne(mode));
	}

	return runs;
}

function summarize(name, runs) {
	const durs = runs.map((r) => r.durationMs);
	const rss = runs.map((r) => r.peakRssKb);
	const failures = runs.filter((r) => r.code !== 1).length;

	return {
		name,
		count: runs.length,
		failures,
		duration: {
			min: Math.min(...durs),
			max: Math.max(...durs),
			mean: mean(durs),
			median: median(durs),
			p95: percentile(durs, 95),
		},
		rss: {
			min: Math.min(...rss),
			max: Math.max(...rss),
			mean: mean(rss),
			median: median(rss),
			p95: percentile(rss, 95),
		},
	};
}

function printSummary(summary) {
	console.log(`\n${summary.name}`);
	console.log(`  runs: ${summary.count} (unexpected exits: ${summary.failures})`);
	console.log(
		`  duration: min ${formatMs(summary.duration.min)}, median ${formatMs(summary.duration.median)}, mean ${formatMs(summary.duration.mean)}, p95 ${formatMs(summary.duration.p95)}, max ${formatMs(summary.duration.max)}`,
	);
	console.log(
		`  peak RSS: min ${formatRssKb(summary.rss.min)}, median ${formatRssKb(summary.rss.median)}, mean ${formatRssKb(summary.rss.mean)}, p95 ${formatRssKb(summary.rss.p95)}, max ${formatRssKb(summary.rss.max)}`,
	);
}

(async () => {
	if (!fs.existsSync(path.resolve(process.cwd(), "dist", "main.js"))) {
		console.error("dist/main.js not found. Run: npm run build");
		process.exit(1);
	}
	if (!fs.existsSync(SNAPSHOT_BLOB)) {
		console.error("snapshot blob not found. Run: npm run snapshot:build");
		process.exit(1);
	}

	console.log(`Benchmarking startup with ${ITERS} runs (${WARMUP} warmups, poll=${POLL_MS}ms)...`);

	const normalRuns = await runMode("normal");
	const snapshotRuns = await runMode("snapshot");

	const normal = summarize("normal (node dist/main.js)", normalRuns);
	const snapshot = summarize("snapshot (node --snapshot-blob ...)", snapshotRuns);

	printSummary(normal);
	printSummary(snapshot);

	const durDelta = ((snapshot.duration.mean - normal.duration.mean) / normal.duration.mean) * 100;
	const rssDelta = ((snapshot.rss.mean - normal.rss.mean) / normal.rss.mean) * 100;

	console.log("\nDelta (snapshot vs normal):");
	console.log(`  mean duration: ${durDelta >= 0 ? "+" : ""}${durDelta.toFixed(1)}%`);
	console.log(`  mean peak RSS: ${rssDelta >= 0 ? "+" : ""}${rssDelta.toFixed(1)}%`);
})();
