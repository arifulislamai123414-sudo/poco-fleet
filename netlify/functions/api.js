const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ADMIN_PASS = process.env.ADMIN_PASSWORD || "ChangeMe2026!";
const AGENT_KEY = process.env.AGENT_API_KEY || "POCO_SECRET_2026";

const DEFAULT_GLOBAL = {
  power_mode: "AUTO",
  compute_target: "CPU", // CPU, GPU, or BOTH
  wallet: "41tdZeuLSSyAk8rkDkPFr7T17hjtNUXU5DU9kahke1ZXR8LV3ZY8WhzUiUPr8BsL3zfwtU9mpFzvdS8djcMNg6nCQiQN5Sj",
  pool: "gulf.moneroocean.stream:10128",
  failsafe_temp: 85,
  failsafe_zero_hash_mins: 3,
  quiet_enabled: false,
  quiet_start: "09:00",
  quiet_end: "16:00",
  banner_note: "",
  agent_update_url: "",
};

async function redisCmd(command, ...args) {
  const res = await fetch(`${REDIS_URL}/${command}/${args.map(encodeURIComponent).join("/")}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
  });
  const data = await res.json();
  return data.result;
}

async function logAudit(message, level = "INFO") {
  const entry = JSON.stringify({ ts: Math.floor(Date.now() / 1000), msg: message, level });
  await redisCmd("LPUSH", "fleet_audit", entry);
  await redisCmd("LTRIM", "fleet_audit", 0, 79);
}

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-API-Key, X-Admin-Pass",
  };

  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers, body: "" };

  const body = event.body ? JSON.parse(event.body) : {};
  const action = event.queryStringParameters?.action;

  // 1. AGENT HEARTBEAT
  if (action === "heartbeat") {
    if (event.headers["x-api-key"] !== AGENT_KEY) {
      return { statusCode: 403, headers, body: JSON.stringify({ error: "Forbidden" }) };
    }
    const wid = body.worker_id;
    body.last_seen = Math.floor(Date.now() / 1000);
    await redisCmd("HSET", "fleet_rigs", wid, JSON.stringify(body));

    if (body.alert_event) {
      await logAudit(`${wid}: ${body.alert_event}`, "ALERT");
    }

    const [globalRaw, overrideRaw, pendingCmd] = await Promise.all([
      redisCmd("GET", "global_config"),
      redisCmd("HGET", "rig_overrides", wid),
      redisCmd("HGET", "rig_commands", wid),
    ]);

    if (pendingCmd) {
      await redisCmd("HDEL", "rig_commands", wid);
    }

    const globalCfg = globalRaw ? { ...DEFAULT_GLOBAL, ...JSON.parse(globalRaw) } : DEFAULT_GLOBAL;
    const rigOverride = overrideRaw ? JSON.parse(overrideRaw) : {};

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ...globalCfg,
        ...rigOverride,
        one_time_cmd: pendingCmd || null,
      }),
    };
  }

  // ADMIN AUTH CHECK
  if (event.headers["x-admin-pass"] !== ADMIN_PASS) {
    return { statusCode: 401, headers, body: JSON.stringify({ error: "Unauthorized" }) };
  }

  // 2. GET FULL FLEET STATUS
  if (action === "status") {
    const [rigsHash, overridesHash, globalRaw, auditRaw] = await Promise.all([
      redisCmd("HGETALL", "fleet_rigs"),
      redisCmd("HGETALL", "rig_overrides"),
      redisCmd("GET", "global_config"),
      redisCmd("LRANGE", "fleet_audit", 0, 49),
    ]);

    const rigs = {};
    for (let i = 0; i < (rigsHash || []).length; i += 2) rigs[rigsHash[i]] = JSON.parse(rigsHash[i + 1]);

    const overrides = {};
    for (let i = 0; i < (overridesHash || []).length; i += 2) overrides[overridesHash[i]] = JSON.parse(overridesHash[i + 1]);

    const audit = (auditRaw || []).map((item) => JSON.parse(item));

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        global: globalRaw ? { ...DEFAULT_GLOBAL, ...JSON.parse(globalRaw) } : DEFAULT_GLOBAL,
        rigs,
        overrides,
        audit,
      }),
    };
  }

  // 3. SAVE GLOBAL CONFIG
  if (action === "save_global") {
    await redisCmd("SET", "global_config", JSON.stringify(body));
    await logAudit(`Global policy updated (Mode: ${body.power_mode} | Engine: ${body.compute_target || "CPU"})`, "INFO");
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 4. SAVE PER-RIG OVERRIDE / ALIAS / GROUP / COMPUTE TARGET
  if (action === "save_override") {
    const { worker_id, override } = body;
    if (!override || Object.keys(override).length === 0) {
      await redisCmd("HDEL", "rig_overrides", worker_id);
      await logAudit(`${worker_id}: Reset to Global profile`, "INFO");
    } else {
      await redisCmd("HSET", "rig_overrides", worker_id, JSON.stringify(override));
      await logAudit(`${worker_id}: Updated profile (${override.compute_target || override.power_mode || override.group || "Custom"})`, "INFO");
    }
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 5. QUEUE ONE-TIME REMOTE COMMAND
  if (action === "send_command") {
    const { worker_ids, command } = body;
    for (const wid of worker_ids) {
      await redisCmd("HSET", "rig_commands", wid, command);
    }
    await logAudit(`Dispatched [${command}] to ${worker_ids.length} rig(s): ${worker_ids.join(", ")}`, "WARN");
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 6. RESTORE FULL JSON BACKUP
  if (action === "restore_backup") {
    if (body.global) await redisCmd("SET", "global_config", JSON.stringify(body.global));
    if (body.overrides) {
      for (const [wid, ov] of Object.entries(body.overrides)) {
        await redisCmd("HSET", "rig_overrides", wid, JSON.stringify(ov));
      }
    }
    await logAudit("Restored fleet configuration from JSON backup", "WARN");
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 7. REMOVE STALE RIG
  if (action === "delete_rig") {
    const { worker_id } = body;
    await redisCmd("HDEL", "fleet_rigs", worker_id);
    await redisCmd("HDEL", "rig_overrides", worker_id);
    await logAudit(`Removed ${worker_id} from fleet registry`, "WARN");
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  return { statusCode: 400, headers, body: JSON.stringify({ error: "Unknown action" }) };
};