// stats_system/screenshotListener.js
// Listens for screenshots in the stats channel
// This file ONLY detects valid screenshot messages

const crypto = require("crypto");
const { getOrCreatePlayer, applyRunStats, checkPlayerGuild } = require("./statsService");
const { extractStatsWithGemini } = require("./geminiVision");
const axios = require("axios");
const { supabase } = require("./supabase");
const { getGuildConfig } = require("./guildConfig");
const { mirrorJobLog } = require("./jobLogMirror");
const { isUserSuspended, alertSuspendedAttempt } = require("./suspendedUsers");
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");

const SUSPICIOUS_REPORTS_CHANNEL_ID = "1579605268030029844";

function buildApproveButtonRow(authorId, guildId, ocrResult = null) {
  const km = ocrResult?.distance_km || 0;
  const time = ocrResult?.time_minutes || 0;
  const income = ocrResult?.income || 0;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`approve_rejected:${authorId}:${guildId}:${km}:${time}:${income}`)
      .setLabel("Approve")
      .setStyle(ButtonStyle.Success)
      .setEmoji("✅"),
    new ButtonBuilder()
      .setCustomId(`reject_rejected:${authorId}:${guildId}`)
      .setLabel("Reject")
      .setStyle(ButtonStyle.Danger)
      .setEmoji("❌")
  );
}
const { addUnbCash } = require("./unbService");
const { scheduleImageRetry } = require("./retryService");

// image extensions we accept
const VALID_IMAGE_TYPES = ["png", "jpg", "jpeg", "webp"];

function isValidImage(url) {
  try {
    const cleanUrl = url.split("?")[0].toLowerCase();
    return VALID_IMAGE_TYPES.some(ext => cleanUrl.endsWith("." + ext));
  } catch {
    return false;
  }
}

async function reactWithErrorCode(message, codeString) {
  const digitEmojis = {
    "0": "1579608209797283990",
    "1": "1579608191228977307",
    "2": "1579607409066774638",
    "3": "1579608203568619603",
    "4": "1579608207020785756",
    "5": "1579608214989709342",
    "6": "1579608194307858543",
    "7": "1579608196866379868",
    "8": "1579608212347555920",
    "9": "1579608199051477094"
  };
  try {
    await message.react("1530700762219544637").catch(() => {}); // new reject emoji
    for (const char of codeString) {
      const emojiId = digitEmojis[char];
      if (emojiId) {
        await message.react(emojiId).catch(() => {});
      }
    }
  } catch (err) {
    console.error("[REACT_ERROR] Failed to react with code:", err);
  }
}

function getErrorCodeForError(err) {
  const msg = err.message || "";
  
  if (msg.includes("Independent Driver")) {
    return "107";
  }
  if (msg.includes("You are a driver at")) {
    return "102";
  }
  if (msg.includes("This server is not an approved VTC")) {
    return "103";
  }
  if (msg.includes("No Cheating") || msg.includes("duplicate")) {
    return "104";
  }
  if (msg.includes("Layout verification failed") || msg.includes("does not match")) {
    return "105";
  }
  if (msg.includes("Invalid distance or time")) {
    return "203";
  }
  if (msg.includes("Invalid income")) {
    return "204";
  }
  if (msg.includes("exceeds limit of") && msg.includes("km")) {
    return "205";
  }
  if (msg.includes("physically impossible")) {
    return "206";
  }
  if (msg.includes("Income") && msg.includes("exceeds limit of") && !msg.includes("per km")) {
    return "207";
  }
  if (msg.includes("Income per km")) {
    return "208";
  }
  if (msg.includes("Level regression detected")) {
    return "209";
  }
  if (msg.includes("Remove penalties button is disabled")) {
    return "210";
  }
  if (msg.includes("Duplicate job-data fingerprint")) {
    return "211";
  }
  
  return null; // System / API temporary errors are queued for retry instead of sending code 301
}

function registerScreenshotListener(client) {
  client.on("messageCreate", async (message) => {
    let mirroredMessage = null;
    let imageBuffer = null;
    let contentType = null;
    let attachmentUrl = null;
    let lastOcrResult = null;

    try {
      // ignore bots
      if (message.author.bot) return;

      // Get server-specific config
      const guildConfig = await getGuildConfig(message.guild?.id);

      // only allow screenshots in the defined channel
      if (!guildConfig.screenshot_channel_id || message.channel.id !== guildConfig.screenshot_channel_id) return;

      // ══ PRIORITY #1: Mirror to NMC master job-log channel ══
      try {
        mirroredMessage = await mirrorJobLog(client, message, guildConfig, guildConfig.guild_name);
      } catch (err) {
        console.error("[MIRROR] Mirror fire failed:", err.message);
      }

      // ══ SUSPENSION CHECK ══
      const suspension = await isUserSuspended(message.author.id);
      if (suspension) {
        const reason = suspension.reason || "No reason specified";
        await message.reactions.cache.get("⏳")?.remove().catch(() => {});
        await reactWithErrorCode(message, "106");

        // Send standard message in channel
        await message.channel.send(`You are suspended due to: **${reason}**\n-# *This message was meant for <@${message.author.id}>.*`).catch(() => {});

        if (mirroredMessage) {
          try {
            const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
            const firstAttachment = mirroredMessage.attachments.first();
            if (firstAttachment) {
              embed.setImage(`attachment://${firstAttachment.name}`);
            }
            embed.setDescription(embed.data.description + "\n\n<a:rejected_redo:1530700762219544637> Rejected (Code: 106)");
            await mirroredMessage.edit({ embeds: [embed] });
          } catch (editErr) {
            console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
          }
        }

        alertSuspendedAttempt(
          client,
          message.author.id,
          message.author.username,
          message.guild?.name || "Unknown Server"
        ).catch(err => console.error("[SuspendedAlert] Alert failed:", err));
        return;
      }

      // delete any text-only messages in screenshot channel
      if (message.content && message.content.trim().length > 0 && message.attachments.size === 0) {
        await message.delete().catch(() => { });
        return;
      }

      // must have exactly ONE attachment
      if (!message.attachments || message.attachments.size !== 1) {
        if (message.attachments && message.attachments.size > 1) {
          await reactWithErrorCode(message, "105");
          if (mirroredMessage) {
            try {
              const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
              const firstAttachment = mirroredMessage.attachments.first();
              if (firstAttachment) {
                embed.setImage(`attachment://${firstAttachment.name}`);
              }
              embed.setDescription(embed.data.description + "\n\n<a:rejected_redo:1530700762219544637> Rejected (Code: 105)");
              await mirroredMessage.edit({ embeds: [embed] });
            } catch (editErr) {
              console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
            }
          }
        }
        return;
      }

      const attachment = [...message.attachments.values()][0];
      attachmentUrl = attachment.url;

      // attachment must be an image
      if (!isValidImage(attachment.url)) {
        await reactWithErrorCode(message, "105");
        if (mirroredMessage) {
          try {
            const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
            const firstAttachment = mirroredMessage.attachments.first();
            if (firstAttachment) {
              embed.setImage(`attachment://${firstAttachment.name}`);
            }
            embed.setDescription(embed.data.description + "\n\n<a:rejected_redo:1530700762219544637> Rejected (Code: 105)");
            await mirroredMessage.edit({ embeds: [embed] });
          } catch (editErr) {
            console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
          }
        }
        return;
      }

      // VALID screenshot detected
      await message.react("⏳");

      // Verify player company/guild lock BEFORE downloading, duplicate hashing, or calling OCR
      await checkPlayerGuild(message.author.id, message.guild.id);

      const imgResp = await axios.get(attachment.url, { responseType: "arraybuffer" });
      contentType = imgResp.headers["content-type"] || "image/jpeg";
      imageBuffer = Buffer.from(imgResp.data);

      // Hash is synchronous
      const imageHash = crypto
        .createHash("sha256")
        .update(imageBuffer)
        .digest("hex");

      const [{ data: existing }, ocrResult] = await Promise.all([
        supabase.from("runs").select("id").eq("image_hash", imageHash).limit(1),
        extractStatsWithGemini(imageBuffer, attachment.url, contentType)
      ]);

      // ── Edit mirrored message with OCR extracted data as soon as OCR is complete ──
      if (mirroredMessage && ocrResult && ocrResult.valid) {
        try {
          const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
          const firstAttachment = mirroredMessage.attachments.first();
          if (firstAttachment) {
            embed.setImage(`attachment://${firstAttachment.name}`);
          }
          const totalMin = Number(ocrResult.time_minutes) || 0;
          const hrs = Math.floor(totalMin / 60);
          const mins = totalMin % 60;
          const timeStr = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
          const ocrText = `🛣️: ${ocrResult.distance_km} km\n⏱️: ${timeStr}\n💶: ${ocrResult.income}\n🏆: ${ocrResult.level}\nDmgP: ${ocrResult.damage_penalty}\nTmP: ${ocrResult.time_penalty}\nXP: ${ocrResult.xp}`;
          embed.setDescription(embed.data.description + "\n\n" + ocrText);
          await mirroredMessage.edit({ embeds: [embed] });
        } catch (editErr) {
          console.error("[MIRROR_EDIT] Failed to edit mirror embed with OCR:", editErr);
        }
      }

      // 1️⃣ Duplicate check (always wins over OCR result)
      if (existing && existing.length > 0) {
        await message.reactions.cache.get("⏳")?.remove().catch(() => {});
        await reactWithErrorCode(message, "104");

        if (mirroredMessage) {
          try {
            const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
            const firstAttachment = mirroredMessage.attachments.first();
            if (firstAttachment) {
              embed.setImage(`attachment://${firstAttachment.name}`);
            }
            embed.setDescription(embed.data.description + "\n\n<a:rejected_redo:1530700762219544637> Rejected (Code: 104)");
            await mirroredMessage.edit({ embeds: [embed] });
          } catch (editErr) {
            console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
          }
        }
        return;
      }

      // 2️⃣ AI Failure / Pipeline Unreachable (Queue for 15-minute retry)
      if (ocrResult === null) {
        console.log(`[ScreenshotListener] AI Pipeline temporarily unavailable. Queuing for 15-minute retry...`);
        if (imageBuffer) {
          await scheduleImageRetry({
            message,
            mirroredMessage,
            imageBuffer,
            contentType,
            authorId: message.author.id,
            guildId: message.guild.id,
            authorUsername: message.author.username,
            authorDisplayName: message.author.globalName || message.member?.displayName || message.author.username,
            originalUrl: attachmentUrl
          });
        }
        return;
      }

      // 3️⃣ Visual Layout Anticheat Rejection (Code 105)
      if (ocrResult.valid === false) {
        console.log(`[ScreenshotListener] Image rejected: does not match TOE3 layout. Reacting with Code 105.`);
        await message.reactions.cache.get("⏳")?.remove().catch(() => {});
        await reactWithErrorCode(message, "105");

        if (mirroredMessage) {
          try {
            const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
            const firstAttachment = mirroredMessage.attachments.first();
            if (firstAttachment) {
              embed.setImage(`attachment://${firstAttachment.name}`);
            }
            embed.setDescription(embed.data.description + "\n\n<a:rejected_redo:1530700762219544637> Rejected (Code: 105 - Layout Verification Failed)");
            await mirroredMessage.edit({
              embeds: [embed],
              components: [buildApproveButtonRow(message.author.id, message.guild.id, null)]
            });
          } catch (editErr) {
            console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
          }
        }
        return;
      }

      lastOcrResult = ocrResult;
      ocrResult.image_hash = imageHash;

      if (ocrResult.remove_penalties_disabled) {
        throw new Error("Remove penalties button is disabled. Please submit a valid job log.");
      }

      // 4️⃣ Job-Data Fingerprinting (reject if duplicate, warn suspicious channel if AI-edited or unusual filename)
      const fpRaw = `${ocrResult.distance_km}|${ocrResult.time_minutes}|${ocrResult.fuel_consumed || 0}|${ocrResult.time_penalty || 0}|${ocrResult.damage_penalty || 0}|${ocrResult.income}`;
      const jobFingerprint = crypto.createHash("sha256").update(fpRaw).digest("hex");
      ocrResult.job_fingerprint = jobFingerprint;

      let fpMatch = null;
      try {
        const { data } = await supabase
          .from("runs")
          .select("id, player_id, created_at")
          .eq("job_fingerprint", jobFingerprint)
          .limit(1)
          .maybeSingle();
        fpMatch = data;
      } catch (fpErr) {
        console.warn("[Fingerprint] Check failed:", fpErr.message);
      }

      if (fpMatch) {
        throw new Error(`Duplicate job-data fingerprint (matches run #${fpMatch.id})`);
      }

      try {
        const firstAttachmentName = message.attachments.first()?.name || "";
        const lowerName = firstAttachmentName.toLowerCase();
        const nonScreenshotName = !lowerName.includes("screenshot") && !lowerName.startsWith("truckers_of_europe_3");

        if (ocrResult.ai_edited_suspicion || nonScreenshotName) {
          const warnChannel = await client.channels.fetch(SUSPICIOUS_REPORTS_CHANNEL_ID).catch(() => null);
          if (warnChannel) {
            const reasons = [];
            if (ocrResult.ai_edited_suspicion) reasons.push("Possible AI-edited or pasted numbers detected by Vision");
            if (nonScreenshotName) reasons.push(`Unusual filename (\`${firstAttachmentName || "unknown"}\` does not start with \`Screenshot\`)`);

            const warnEmbed = new EmbedBuilder()
              .setColor(0xffaa00)
              .setTitle("⚠️ Suspicious Job Log (Auto-Approved)")
              .setDescription(
                `👤 **Driver:** <@${message.author.id}> (\`${message.author.tag}\`)\n` +
                `🏢 **Guild:** ${guildConfig.guild_name || message.guild.name} (\`${message.guild.id}\`)\n` +
                `🔍 **Reason:** ${reasons.join(" • ")}\n` +
                `📊 **Stats:** ${ocrResult.distance_km} km | ${ocrResult.time_minutes} min | \$${ocrResult.income} | Fuel: ${ocrResult.fuel_consumed || 0} | TimePen: ${ocrResult.time_penalty || 0} | DmgPen: ${ocrResult.damage_penalty || 0}\n` +
                `🔗 **Message:** [Jump to Message](${message.url})`
              )
              .setTimestamp();
            await warnChannel.send({ embeds: [warnEmbed] }).catch(() => {});
          }
        }
      } catch (fpErr) {
        console.warn("[Fingerprint] Check failed:", fpErr.message);
      }

      let player;
      player = await getOrCreatePlayer(
        message.author.id,
        message.author.username,
        message.author.globalName || message.member?.displayName || message.author.username,
        message.guild.id
      );

      const { starsEarned, runId } = await applyRunStats(
        player.id,
        ocrResult,
        client
      );

      // ── UNB Economy Integration: Add money to UNB account if enabled ──
      if (guildConfig.enable_unb_economy) {
        const incomeAmount = Number(ocrResult.income) || 0;
        if (incomeAmount > 0) {
          addUnbCash(message.guild.id, message.author.id, incomeAmount, "UVS Job Log Payout").catch(err => {
            console.error("[UNB_HOOK_ERROR] Failed to trigger UNB cash add:", err);
          });
        }
      }

      await message.reactions.cache.get("⏳")?.remove().catch(() => {});
      await message.react("1530697317697585153"); // <a:green_tick:1530697317697585153>

      // ── HQ Server: react with VTC logo emoji if the driver belongs to a company ──
      const isHQServer = message.guild.id === process.env.HQ_GUILD_ID;
      if (isHQServer && player.guild_id) {
        try {
          const { data: vtcRow } = await supabase
            .from("approved_guilds")
            .select("logo_emojis")
            .eq("guild_id", player.guild_id)
            .maybeSingle();

          if (vtcRow?.logo_emojis) {
            // Parse emoji string like <:HLT:1534843687132205209> and extract the ID
            const emojiMatch = vtcRow.logo_emojis.match(/<a?:[\w]+:(\d+)>/);
            if (emojiMatch) {
              await message.react(emojiMatch[1]).catch(() => {});
            }
          }
        } catch (logoErr) {
          console.error("[HQ Logo React] Failed to react with VTC logo:", logoErr.message);
        }
      }

      // Use server-specific star emojis
      if (starsEarned >= 1) await message.react(guildConfig.star_1_emoji).catch(() => { });
      if (starsEarned >= 2) await message.react(guildConfig.star_2_emoji).catch(() => { });
      if (starsEarned >= 3) await message.react(guildConfig.star_3_emoji).catch(() => { });

      if (mirroredMessage) {
        try {
          const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
          const firstAttachment = mirroredMessage.attachments.first();
          if (firstAttachment) {
            embed.setImage(`attachment://${firstAttachment.name}`);
          }
          embed.setDescription(embed.data.description + "\n\n<a:green_tick:1530697317697585153> Accepted");
          if (runId) {
            embed.setFooter({ text: `User ID: ${message.author.id} | Sr. No: ${runId}` });
          }
          await mirroredMessage.edit({ embeds: [embed] });
        } catch (editErr) {
          console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
        }
      }

      console.log("GEMINI RESULT:", ocrResult);

    } catch (err) {
      console.error("Screenshot listener error:", err);

      try {
        const code = getErrorCodeForError(err);

        // If no definitive code (e.g. unexpected system/DB/timeout error previously code 301), queue for 15-minute retry!
        if (!code) {
          console.log(`[ScreenshotListener] Temporary system/network exception caught. Queuing for 15-minute retry...`);
          if (imageBuffer) {
            await scheduleImageRetry({
              message,
              mirroredMessage,
              imageBuffer,
              contentType,
              authorId: message.author.id,
              guildId: message.guild.id,
              authorUsername: message.author.username,
              authorDisplayName: message.author.globalName || message.member?.displayName || message.author.username,
              originalUrl: attachmentUrl
            });
          }
          return;
        }

        // For definitive rejections (102, 103, 104, 105, 106, 107, 203-209), remove ⏳ and react with error code
        await message.reactions.cache.get("⏳")?.remove().catch(() => {});
        await reactWithErrorCode(message, code);

        if (code === "102") {
          const text = err.message.replace("🚫 ", "");
          await message.channel.send(`${text}\n-# *This message was meant for <@${message.author.id}>.*`).catch(() => {});
        } else if (code === "103") {
          const text = err.message.replace("❌ ", "");
          await message.channel.send(`${text}\n-# *This message was meant for <@${message.author.id}>.*`).catch(() => {});
        } else if (code === "210") {
          await message.channel.send(`❌ **Rejected (Code 210):** The "Remove penalties" button appears disabled. Please submit a valid job log.\n-# *This message was meant for <@${message.author.id}>.*`).catch(() => {});
        }

        if (mirroredMessage) {
          try {
            const embed = EmbedBuilder.from(mirroredMessage.embeds[0]);
            const firstAttachment = mirroredMessage.attachments.first();
            if (firstAttachment) {
              embed.setImage(`attachment://${firstAttachment.name}`);
            }
            embed.setDescription(embed.data.description + `\n\n<a:rejected_redo:1530700762219544637> Rejected (Code: ${code})`);
            await mirroredMessage.edit({
              embeds: [embed],
              components: [buildApproveButtonRow(message.author.id, message.guild.id, lastOcrResult)]
            });
          } catch (editErr) {
            console.error("[MIRROR_EDIT] Failed to edit mirror status:", editErr);
          }
        }
      } catch (cleanupErr) {
        console.error("Failed to execute error cleanup reactions:", cleanupErr);
      }
    }
  });
}

async function handleApprovalButton(interaction) {
  const { isOwner } = require("../owner");
  if (!isOwner(interaction.user.id)) {
    return interaction.reply({ content: "❌ Permission denied.", ephemeral: true });
  }

  const parts = interaction.customId.split(":");
  const action = parts[0];

  if (action === "reject_rejected") {
    await interaction.deferUpdate();
    try {
      const embed = EmbedBuilder.from(interaction.message.embeds[0]);
      const firstAttachment = interaction.message.attachments.first();
      if (firstAttachment) {
        embed.setImage(`attachment://${firstAttachment.name}`);
      }
      embed.setDescription((embed.data.description || "") + `\n\n❌ Manually Rejected by <@${interaction.user.id}>`);
      await interaction.message.edit({ embeds: [embed], components: [] });
    } catch (err) {
      console.error("[ManualReject] Failed to update mirror message:", err);
    }
    return;
  }

  if (action === "approve_rejected") {
    await interaction.deferUpdate();
    const [, authorId, guildId, kmStr, timeStr, incomeStr] = parts;
    const ocrResult = {
      distance_km: Number(kmStr) || 0,
      time_minutes: Number(timeStr) || 0,
      income: Number(incomeStr) || 0,
    };

    try {
      const user = await interaction.client.users.fetch(authorId).catch(() => null);
      const player = await getOrCreatePlayer(
        authorId,
        user?.username || "unknown",
        user?.globalName || user?.username || "unknown",
        guildId
      );

      const { starsEarned, runId } = await applyRunStats(player.id, ocrResult, interaction.client);
      const guildConfig = await getGuildConfig(guildId);

      if (guildConfig.enable_unb_economy && ocrResult.income > 0) {
        addUnbCash(guildId, authorId, ocrResult.income, "UVS Job Log Payout (Manual Approval)").catch(err => {
          console.error("[UNB_HOOK_ERROR] Failed to trigger UNB cash add:", err);
        });
      }

      // Update original job log message reactions
      const desc = interaction.message.embeds[0]?.description || "";
      const urlMatch = desc.match(/https:\/\/discord\.com\/channels\/\d+\/(\d+)\/(\d+)/);
      if (urlMatch) {
        const [, origChannelId, origMessageId] = urlMatch;
        const origChannel = await interaction.client.channels.fetch(origChannelId).catch(() => null);
        const origMsg = origChannel ? await origChannel.messages.fetch(origMessageId).catch(() => null) : null;
        if (origMsg) {
          await origMsg.reactions.removeAll().catch(async () => {
            for (const reaction of origMsg.reactions.cache.values()) {
              await reaction.users.remove(interaction.client.user.id).catch(() => {});
            }
          });
          await origMsg.react("1530697317697585153").catch(() => {}); // <a:green_tick:1530697317697585153>
          if (starsEarned >= 1) await origMsg.react(guildConfig.star_1_emoji).catch(() => {});
          if (starsEarned >= 2) await origMsg.react(guildConfig.star_2_emoji).catch(() => {});
          if (starsEarned >= 3) await origMsg.react(guildConfig.star_3_emoji).catch(() => {});
        }
      }

      // Update mirror embed
      const embed = EmbedBuilder.from(interaction.message.embeds[0]);
      const firstAttachment = interaction.message.attachments.first();
      if (firstAttachment) {
        embed.setImage(`attachment://${firstAttachment.name}`);
      }
      embed.setDescription(desc + `\n\n<a:green_tick:1530697317697585153> Manually Approved by <@${interaction.user.id}>`);
      if (runId) {
        embed.setFooter({ text: `User ID: ${authorId} | Sr. No: ${runId}` });
      }
      await interaction.message.edit({ embeds: [embed], components: [] });
    } catch (err) {
      console.error("[ManualApprove] Failed to approve rejected run:", err);
      await interaction.followUp({ content: `❌ Failed to approve run: ${err.message}`, ephemeral: true }).catch(() => {});
    }
  }
}

module.exports = { registerScreenshotListener, handleApprovalButton };
