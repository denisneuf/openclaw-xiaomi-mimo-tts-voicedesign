import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { appendFileSync, writeFileSync, readFileSync, mkdirSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";

const LOG = (msg) => {
  try {
    appendFileSync("/tmp/voicedesign-exec-log.txt", `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch(e) {
    // ignore
  }
};

LOG("MODULE LOADED - top level execution");

const PROVIDER_ID = "xiaomi-voicedesign";
const DEFAULT_MODEL = "mimo-v2.5-tts-voicedesign";
const DEFAULT_BASE_URL = "https://api.xiaomimimo.com/v1";
const DEFAULT_STYLE = "Warm, natural, and friendly voice with clear pronunciation and conversational pacing.";
const ENV_KEY = "XIAOMI_API_KEY";
// Límites para que un comando no pueda disparar el gasto de la cuenta:
// segmentos y longitud por segmento en /vd dialogue.
const MAX_SEGMENTS = 50;
const MAX_SEGMENT_CHARS = 2000;

// Runtime toggle state — persists within the process
let _optimizeTextPreview = undefined; // undefined → fallback to persona/provider config, then true

function parseOptimizeArg(arg) {
  const val = (arg || "").trim().toLowerCase();
  if (val === "off" || val === "false" || val === "0") return false;
  if (val === "on" || val === "true" || val === "1") return true;
  return undefined; // unknown → status-only
}

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Xiaomi MiMo VoiceDesign",
  description: "Voice design TTS via Xiaomi MiMo V2.5 VoiceDesign model",
  register(api) {
    LOG("register() CALLED - api keys: " + Object.keys(api).join(", "));

    // ── Plugin command: /vd optimize [on|off|status] ──
    api.registerCommand({
      name: "vd",
      description: "Control VoiceDesign plugin settings. Usage: /vd optimize [on|off|status]",
      acceptsArgs: true,
      requireAuth: true,
      handler(ctx) {
        const args = (ctx.args || "").trim();
        const parts = args.split(/\s+/);
        const sub = parts[0]?.toLowerCase();

        if (sub === "optimize") {
          const newVal = parseOptimizeArg(parts[1]);
          if (newVal === undefined) {
            // status display
            const current = _optimizeTextPreview === undefined
              ? "default (true)"
              : String(_optimizeTextPreview);
            return {
              text: `📢 VoiceDesign optimizeTextPreview: \`${current}\`\nToggle with \`/vd optimize on\` or \`/vd optimize off\``,
            };
          }
          _optimizeTextPreview = newVal;
          LOG(`Command: /vd optimize ${newVal}`);
          return {
            text: `✅ VoiceDesign optimizeTextPreview → \`${newVal}\``,
          };
        }

        if (sub === "dialogue") {
          // Parse: persona:: text || persona:: text || persona:: text...
          // Optional flags: --title <name> --out <dir>
          let fullText = parts.slice(1).join(" ");
          let dialogueTitle = "";
          let outDir = "";

          // Extract --title <name>
          const titleMatch = fullText.match(/--title\s+([^\s]+)/);
          if (titleMatch) {
            dialogueTitle = titleMatch[1].replace(/[^a-zA-Z0-9_-]/g, "_");
            fullText = fullText.replace(/--title\s+[^\s]+/, "").trim();
          }

          // Extract --out <path>
          const outMatch = fullText.match(/--out\s+(\S+)/);
          if (outMatch) {
            const rawPath = outMatch[1];
            outDir = rawPath.startsWith("~") ? path.resolve(os.homedir(), rawPath.replace(/^~\//, "")) : path.resolve(rawPath);
            fullText = fullText.replace(/--out\s+\S+/, "").trim();
          }

          LOG("dialogue: fullText=" + fullText.substring(0, 200));
          if (dialogueTitle) LOG("dialogue: title=" + dialogueTitle);
          if (outDir) LOG("dialogue: outDir=" + outDir);
          const segments = [];
          const rawParts = fullText.split("||");
          LOG("dialogue: rawParts count=" + rawParts.length);
          for (let ri = 0; ri < rawParts.length; ri++) {
            const s = rawParts[ri].trim();
            LOG("dialogue: rawPart[" + ri + "]=" + s.substring(0, 80));
            const sepIdx = s.indexOf("::");
            if (sepIdx > 0) {
              segments.push({ persona: s.substring(0, sepIdx).trim(), text: s.substring(sepIdx + 2).trim() });
            }
          }
          LOG("dialogue: segments found=" + segments.length);

          if (segments.length < 2) {
            return { text: `⚠️  Dialogue needs at least 2 segments (found ${segments.length}).\nfullText: ${fullText.substring(0, 200)}` };
          }

          if (segments.length > MAX_SEGMENTS) {
            return { text: `⚠️  Too many segments (found ${segments.length}, max ${MAX_SEGMENTS}).` };
          }

          const tooLong = segments.findIndex((seg) => seg.text.length > MAX_SEGMENT_CHARS);
          if (tooLong >= 0) {
            return { text: `⚠️  Segment ${tooLong + 1} is too long (${segments[tooLong].text.length} chars, max ${MAX_SEGMENT_CHARS}).` };
          }

          // Read config to lookup persona styles
          const CONFIG_PATH = path.resolve(os.homedir(), ".openclaw/openclaw.json");
          let personas = {};
          let globalStyle = DEFAULT_STYLE;
          try {
            const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
            personas = config.tts?.personas || config.messages?.tts?.personas || {};
            globalStyle = config.tts?.providers?.[PROVIDER_ID]?.style || config.messages?.tts?.providers?.[PROVIDER_ID]?.style || DEFAULT_STYLE;
          } catch (e) {
            LOG("dialogue: failed to read config: " + e.message);
          }

          const apiKey = process.env[ENV_KEY];
          if (!apiKey) {
            return { text: `❌ ${ENV_KEY} not set` };
          }

          // This handler needs to be async for fetch. We'll do a sync approach with a warning.
          // Actually let's return a promise - OpenClaw should support async handlers.
          return (async () => {
            const buffers = [];
            const errors = [];
            const ts = Date.now();
            const segFiles = [];

            // Resolve output directory and file prefix
            const outputDir = outDir || os.tmpdir();
            const filePrefix = dialogueTitle || `voicedesign-dialogue-${ts}`;

            // Ensure output directory exists
            if (outDir) {
              try {
                mkdirSync(outDir, { recursive: true });
              } catch (e) {
                LOG("dialogue: mkdir warning: " + e.message);
              }
            }

            for (let i = 0; i < segments.length; i++) {
              const seg = segments[i];
              const style = personas[seg.persona]?.providers?.[PROVIDER_ID]?.style || globalStyle;

              try {
                LOG(`dialogue segment ${i+1}: [${seg.persona}] ${seg.text.substring(0,60)}`);
                
                const body = {
                  model: DEFAULT_MODEL,
                  messages: [
                    { role: "user", content: style },
                    { role: "assistant", content: seg.text }
                  ],
                  audio: { format: "mp3", optimize_text_preview: false }
                };

                const response = await fetch(`${DEFAULT_BASE_URL}/chat/completions`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "api-key": apiKey },
                  body: JSON.stringify(body),
                  signal: AbortSignal.timeout(30_000),
                });

                if (!response.ok) {
                  const t = await response.text().catch(() => "");
                  errors.push(`seg ${i+1} (${seg.persona}): HTTP ${response.status}`);
                  continue;
                }

                const json = await response.json();
                const audioData = json?.choices?.[0]?.message?.audio?.data;
                if (!audioData) {
                  errors.push(`seg ${i+1}: no audio data`);
                  continue;
                }

                const buf = Buffer.from(audioData, "base64");
                buffers.push(buf);

                // Save individual segment file
                const safeName = seg.persona.replace(/[^a-zA-Z0-9_-]/g, "_");
                const segPath = path.join(outputDir, `${filePrefix}-seg${i+1}-${safeName}.mp3`);
                writeFileSync(segPath, buf);
                segFiles.push(segPath);

              } catch (e) {
                errors.push(`seg ${i+1} (${seg.persona}): ${e.message}`);
              }
            }

            if (buffers.length === 0) {
              return { text: `❌ Dialogue failed: ${errors.join("; ")}` };
            }

            // Concatenate MP3 with ffmpeg for correct duration metadata
            const tempFiles = [];
            const ts2 = Date.now();
            for (let i = 0; i < buffers.length; i++) {
              const tf = path.join(os.tmpdir(), `vd-dialogue-${ts2}-seg${i}.mp3`);
              writeFileSync(tf, buffers[i]);
              tempFiles.push(tf);
            }

            const listFile = path.join(os.tmpdir(), `vd-dialogue-${ts2}-list.txt`);
            const listContent = tempFiles.map(f => `file '${f}'`).join('\n');
            writeFileSync(listFile, listContent);

            const outPath = path.join(outputDir, `${filePrefix}-dialogue.mp3`);
            try {
              execFileSync("ffmpeg", [
                "-f", "concat",
                "-safe", "0",
                "-i", listFile,
                "-c", "copy",
                "-y",
                outPath
              ], { stdio: "pipe", timeout: 60_000 });
            } catch (e) {
              // fallback: simple concatenation if ffmpeg fails
              LOG(`dialogue ffmpeg failed, using fallback: ${e.message}`);
              const cleanBuffers = [buffers[0]];
              for (let i = 1; i < buffers.length; i++) {
                let b = buffers[i];
                if (b.length > 10 && b.slice(0, 3).toString() === "ID3") {
                  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
                  b = b.subarray(10 + size);
                }
                cleanBuffers.push(b);
              }
              writeFileSync(outPath, Buffer.concat(cleanBuffers));
            }

            // Clean up temp files
            for (const tf of tempFiles) {
              try { unlinkSync(tf); } catch {}
            }
            try { unlinkSync(listFile); } catch {}

            LOG(`dialogue complete: ${buffers.length} segments → ${outPath}`);

            const combinedSize = readFileSync(outPath).length;
            let msg = `✅ Dialogue generated (${buffers.length}/${segments.length} segments)\n`;
            msg += `📁 ${outPath} (${(combinedSize / 1024).toFixed(0)} KB)\n`;
            for (let si = 0; si < segFiles.length; si++) {
              msg += `   ${path.basename(segFiles[si])} (${(buffers[si].length / 1024).toFixed(0)} KB)\n`;
            }
            if (errors.length) {
              msg += `\n⚠️ ${errors.length} error(s): ${errors.join("; ")}`;
            }
            return { text: msg };
          })();
        }

        return {
          text: `⚠️  Unknown subcommand: \`/vd ${sub || ""}\`\nUsage: \`/vd optimize [on|off|status]\` | \`/vd dialogue persona:: text || persona:: text [... --title <name> --out <dir>]\``,
        };
      },
    });

    api.registerSpeechProvider({
      id: PROVIDER_ID,
      label: "Xiaomi MiMo VoiceDesign",
      aliases: ["mimo-voicedesign"],
      defaultModel: DEFAULT_MODEL,
      models: [DEFAULT_MODEL],
      autoSelectOrder: 44,

      resolveConfig({ rawConfig }) {
        LOG("resolveConfig called, rawConfig: " + JSON.stringify(rawConfig));

        // 1. Find the active persona config
        const activePersonaName = rawConfig?.persona;
        const personaEntry = activePersonaName
          ? rawConfig?.personas?.[activePersonaName]
          : undefined;
        const personaProviderConfig = personaEntry
          ? personaEntry?.providers?.[PROVIDER_ID]
          : undefined;

        // 2. Global provider config (rawConfig[PROVIDER_ID])
        const globalProviderConfig = rawConfig?.[PROVIDER_ID] || {};

        // 3. Merge: persona takes precedence over global
        const merged = { ...globalProviderConfig, ...personaProviderConfig };

        // 4. Resolve style: merged > rawConfig direct > personaStyle/voiceStyle > default
        const style =
          merged?.style ||
          rawConfig?.style ||
          rawConfig?.voiceStyle ||
          rawConfig?.personaStyle ||
          DEFAULT_STYLE;

        const model = merged?.model || DEFAULT_MODEL;

        // 5. Pass through all fields from merged config (optimizeTextPreview, format, etc.)
        const result = { model, style };
        for (const key of Object.keys(merged)) {
          if (key !== "model" && key !== "style") {
            result[key] = merged[key];
          }
        }

        LOG("resolveConfig returns: " + JSON.stringify(result));
        return result;
      },

      isConfigured({ providerConfig }) {
        LOG("isConfigured called, providerConfig keys: " + (providerConfig ? Object.keys(providerConfig).join(",") : "undefined"));
        const apiKey =
          providerConfig?.apiKey ||
          process.env[ENV_KEY];
        const result = !!apiKey;
        LOG("isConfigured returns: " + result);
        return result;
      },

      async synthesize(req) {
        LOG("synthesize() CALLED. req keys: " + Object.keys(req).join(","));
        LOG("req.text: " + (req.text || "").substring(0, 100));
        LOG("req.providerConfig: " + JSON.stringify(req.providerConfig));
        LOG("req.providerOverrides: " + JSON.stringify(req.providerOverrides));
        LOG("req.personaConfig: " + JSON.stringify(req.personaConfig));

        const apiKey =
          req.providerConfig?.apiKey ||
          process.env[ENV_KEY];

        if (!apiKey) {
          LOG("ERROR: No API key");
          throw new Error(
            `Xiaomi VoiceDesign: API key missing. Set ${ENV_KEY} environment variable.`
          );
        }

        const model = req.providerOverrides?.model ||
          req.providerConfig?.model ||
          DEFAULT_MODEL;

        const style = req.providerOverrides?.style ||
          req.providerConfig?.style ||
          req.providerConfig?.personaStyle ||
          req.personaConfig?.style ||
          DEFAULT_STYLE;

        const baseUrl = (
          req.providerConfig?.baseUrl ||
          DEFAULT_BASE_URL
        ).replace(/\/+$/, "");

        const format = req.providerOverrides?.format ||
          req.providerConfig?.format ||
          "mp3";

        // Precedence: providerOverrides > runtime toggle (/vd optimize) > personaConfig (/tts persona) > providerConfig (JSON) > default true
        const optimizeTextPreview = req.providerOverrides?.optimizeTextPreview ??
          (_optimizeTextPreview !== undefined ? _optimizeTextPreview : undefined) ??
          req.personaConfig?.optimizeTextPreview ??
          req.providerConfig?.optimizeTextPreview ??
          true;

        LOG("Resolved style: " + style);
        LOG("Resolved model: " + model);
        LOG("Resolved format: " + format);
        LOG("Resolved optimizeTextPreview: " + optimizeTextPreview);

        const body = {
          model,
          messages: [
            { role: "user", content: style },
            { role: "assistant", content: req.text },
          ],
          audio: { format, optimize_text_preview: optimizeTextPreview },
        };

        LOG("PAYLOAD: " + JSON.stringify(body));

        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "api-key": apiKey,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(req.timeoutMs || 60_000),
        });

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(
            `Xiaomi VoiceDesign API error (${response.status}): ${text}`
          );
        }

        const json = await response.json();
        const audioData =
          json?.choices?.[0]?.message?.audio?.data;

        if (!audioData) {
          throw new Error(
            "Xiaomi VoiceDesign: response missing audio.data"
          );
        }

        const audioBuffer = Buffer.from(audioData, "base64");

        LOG("Synthesize success, audio size: " + audioBuffer.length + " bytes");

        return {
          audioBuffer,
          outputFormat: format,
          fileExtension: `.${format}`,
          voiceCompatible: false,
        };
      },
    });
  },
});
