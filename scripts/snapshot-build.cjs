const path = require("node:path");
const { startupSnapshot } = require("node:v8");
const Module = require("node:module");

// Keep this lightweight and stable. Node's snapshot builder runs in a
// constrained mode (no async/dynamic import support here).
require("node:fs");
require("node:path");
require("node:os");

const entryPath = path.resolve(process.cwd(), "dist/main.js");

startupSnapshot.setDeserializeMainFunction(() => {
	// Insert script path so argv layout matches normal `node dist/main.js ...`
	process.argv.splice(1, 0, entryPath);
	Module.Module.runMain(entryPath);
});
