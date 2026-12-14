//efsd
const { spawn } = require("child_process");
const path = require("path");

const INDEX_PATH = path.join(__dirname, "index.js");

function startBot() {
  console.log("[Runner] Starting index.js...");
  const child = spawn(process.execPath, [INDEX_PATH], {
    cwd: __dirname,
    env: process.env,
    stdio: "inherit",
  });

  child.on("exit", (code, signal) => {
    console.log(`[Runner] index.js exited (code=${code}, signal=${signal}). Restarting in 1s...`);
    setTimeout(startBot, 1000);
  });

  child.on("error", (err) => {
    console.error("[Runner] Failed to start index.js:", err.message);
    setTimeout(startBot, 3000);
  });
}

startBot();
