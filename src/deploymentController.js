const os = require("os");
const crypto = require("crypto");

const PRIORITY_MAP = {
  development: 1,
  laptop: 1,
  home: 2,
  railway: 3,
};

function resolveEnvironment() {
  const raw = (process.env.BOT_ENV || "").trim().toLowerCase();
  if (raw && PRIORITY_MAP[raw]) {
    return raw === "laptop" ? "development" : raw;
  }
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) {
    return "railway";
  }
  return "home";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startWithDeploymentLock({ botName, supabase, client, token }) {
  const environment = resolveEnvironment();
  const priority = PRIORITY_MAP[environment] || 3;
  const instanceId = `${environment}-${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const leaseSeconds = 30;
  const heartbeatMs = 10000;

  let fencingToken = null;
  let heartbeatTimer = null;
  let shuttingDown = false;

  async function releaseLock() {
    if (fencingToken === null) return;
    const tokenToRelease = fencingToken;
    fencingToken = null;
    try {
      await supabase.rpc("release_deployment_lock", {
        p_bot_name: botName,
        p_instance_id: instanceId,
        p_fencing_token: tokenToRelease,
      });
      console.log(`[Deployment:${botName}] Released lock (${instanceId}).`);
    } catch (err) {
      console.error(`[Deployment:${botName}] Error releasing lock:`, err.message || err);
    }
  }

  async function gracefulShutdown(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Deployment:${botName}] Shutting down (${reason})...`);
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try {
      if (client && typeof client.destroy === "function") {
        client.destroy();
      }
    } catch (err) {
      console.error(`[Deployment:${botName}] Error destroying Discord client:`, err.message || err);
    }
    await releaseLock();
    process.exit(exitCode);
  }

  process.on("SIGINT", () => gracefulShutdown("SIGINT", 0));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM", 0));

  console.log(
    `[Deployment:${botName}] Starting controller as ${instanceId} (env=${environment}, priority=${priority})`
  );

  while (!shuttingDown) {
    const { data, error } = await supabase.rpc("acquire_deployment_lock", {
      p_bot_name: botName,
      p_instance_id: instanceId,
      p_environment: environment,
      p_priority: priority,
      p_lease_seconds: leaseSeconds,
    });

    if (error) {
      console.error(`[Deployment:${botName}] Lock acquire error:`, error.message || error);
      await sleep(5000);
      continue;
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (row && row.acquired) {
      fencingToken = row.fencing_token;
      console.log(
        `[Deployment:${botName}] Lock acquired! Fencing token=${fencingToken}. Logging into Discord...`
      );

      heartbeatTimer = setInterval(async () => {
        if (shuttingDown || fencingToken === null) return;
        const { data: renewData, error: renewErr } = await supabase.rpc("renew_deployment_lock", {
          p_bot_name: botName,
          p_instance_id: instanceId,
          p_fencing_token: fencingToken,
          p_lease_seconds: leaseSeconds,
        });

        if (renewErr) {
          console.error(`[Deployment:${botName}] Heartbeat error:`, renewErr.message || renewErr);
          return;
        }

        const renewRow = Array.isArray(renewData) ? renewData[0] : renewData;
        if (!renewRow || !renewRow.renewed) {
          const overrideBy = renewRow && renewRow.override_requested_by;
          await gracefulShutdown(
            overrideBy ? `overridden by ${overrideBy}` : "lost lock ownership",
            0
          );
        }
      }, heartbeatMs);

      await client.login(token);
      return;
    }

    const owner = row ? `${row.current_owner} (${row.current_env}, p${row.current_priority})` : "unknown";
    console.log(
      `[Deployment:${botName}] Standby — active owner: ${owner}. Waiting...`
    );
    await sleep(environment === "development" ? 2000 : 10000);
  }
}

module.exports = { startWithDeploymentLock };
