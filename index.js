require("dotenv").config();

const fs = require("fs");
const {
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
} = require("discord.js");
const { Player, QueueRepeatMode } = require("discord-player");
const { DefaultExtractors } = require("@discord-player/extractor");
const { YouTubeDlpExtractor } = require("discord-player-youtubedlp");
const ffmpegPath = require("ffmpeg-static");

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const PREFIX = "!";
const DEBUG = process.env.DEBUG === "1" || process.env.DEBUG === "true";
const VOICE_DEBUG =
  process.env.VOICE_DEBUG === "1" || process.env.VOICE_DEBUG === "true";
const FOOTER_TEXT = "Der Bot sollte nicht scheiße sein. Sieben.";

function log(...args) {
  if (DEBUG) console.log(...args);
}

function voiceLog(...args) {
  if (DEBUG && VOICE_DEBUG) console.log(...args);
}

if (!process.env.DISCORD_TOKEN) {
  throw new Error("DISCORD_TOKEN is missing from .env");
}

if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
  throw new Error("FFmpeg executable was not found.");
}

console.log("[FFmpeg Path Verified]:", ffmpegPath);

// --------------------------------------------------
// CLIENT & PLAYER
// --------------------------------------------------

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ],
});

const player = new Player(client, {
  skipFFmpeg: true,
  ffmpegPath,
});

async function loadExtractors() {
  console.log("[STARTUP] Loading extractors...");

  await player.extractors.loadMulti(DefaultExtractors);
  console.log("[STARTUP] Default extractors loaded.");

  await player.extractors.register(YouTubeDlpExtractor, {
    debug: DEBUG,
    agent: {
      autoCookiesFromBrowser: false,
      cookiesFromBrowser: undefined,
    },
  });
  console.log("[STARTUP] YouTube-DLP extractor loaded.");
}

// --------------------------------------------------
// LIFECYCLE & DIAGNOSTIC CLEANUP
// --------------------------------------------------

const instrumentedConnections = new WeakSet();
const instrumentedNetworkings = new WeakSet();
const instrumentedDaveSessions = new WeakSet();
const instrumentedVoiceWebSockets = new WeakSet();
const instrumentedUdpSockets = new WeakSet();

const daveWatchers = new WeakMap();
const daveStatusTimers = new WeakMap();
const connectionDaveSessions = new WeakMap();
const audioMonitors = new Map();

let lastTrackFinishedAt = null;

function safeDescribe(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `${value.length} bytes`;
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "object") {
    return `[Object: ${value.constructor?.name || "unknown"}]`;
  }
  return value;
}

function wrapMethod(object, methodName, wrapper) {
  if (!object || typeof object[methodName] !== "function") {
    return false;
  }
  object[methodName] = wrapper(object[methodName]);
  return true;
}

function stopAudioMonitor(guildId) {
  const monitor = audioMonitors.get(guildId);
  if (monitor) {
    clearInterval(monitor);
    audioMonitors.delete(guildId);
  }
}

function clearDaveWatcher(networking) {
  const timer = daveWatchers.get(networking);
  if (timer) {
    clearInterval(timer);
    daveWatchers.delete(networking);
  }
}

function clearDaveStatusTimer(dave) {
  const timer = daveStatusTimers.get(dave);
  if (timer) {
    clearInterval(timer);
    daveStatusTimers.delete(dave);
  }
}

function cleanupNetworkingDiagnostics(networking) {
  if (!networking) return;

  clearDaveWatcher(networking);

  const dave = networking.state?.dave;
  if (dave) {
    clearDaveStatusTimer(dave);
  }
}

function cleanupConnectionDiagnostics(connection) {
  if (!connection) return;

  const networking = connection.state?.networking;
  cleanupNetworkingDiagnostics(networking);

  const trackedDave = connectionDaveSessions.get(connection);
  if (trackedDave) {
    clearDaveStatusTimer(trackedDave);
    connectionDaveSessions.delete(connection);
  }
}

// --------------------------------------------------
// VOICE DIAGNOSTICS (GATED BY VOICE_DEBUG)
// --------------------------------------------------

function installDaveDiagnostics(dave, connection) {
  if (!VOICE_DEBUG || !dave) return;

  if (connection) {
    connectionDaveSessions.set(connection, dave);
  }

  if (instrumentedDaveSessions.has(dave)) return;
  instrumentedDaveSessions.add(dave);

  voiceLog("[DAVE] Installing diagnostics.");

  if (typeof dave.on === "function") {
    dave.on("debug", (message) => voiceLog("[DAVE INTERNAL]", message));
    dave.on("transitioned", (id) => voiceLog("[DAVE TRANSITIONED]", id));
    dave.on("keyPackage", (packageData) =>
      voiceLog("[DAVE KEY PACKAGE]", { bytes: packageData?.length }),
    );
    dave.on("invalidateTransition", (id) =>
      voiceLog("[DAVE INVALIDATE TRANSITION]", id),
    );
  }

  const methods = [
    "prepareEpoch",
    "prepareTransition",
    "executeTransition",
    "processProposals",
    "processCommit",
    "processWelcome",
  ];

  for (const method of methods) {
    wrapMethod(dave, method, (original) => {
      return function (...args) {
        voiceLog(`[DAVE ${method}]`, { arguments: args.map(safeDescribe) });
        try {
          const result = original.apply(this, args);
          if (Buffer.isBuffer(result)) {
            voiceLog(`[DAVE ${method} RESULT]`, {
              resultType: "Buffer",
              payloadBytes: result.length,
            });
          } else {
            voiceLog(`[DAVE ${method} RESULT]`, result);
          }
          return result;
        } catch (error) {
          console.error(`[DAVE ${method} ERROR]`, error);
          throw error;
        }
      };
    });
  }

  let encryptionCalls = 0;
  wrapMethod(dave, "encrypt", (original) => {
    return function (packet) {
      encryptionCalls++;
      const shouldLog = encryptionCalls <= 5 || encryptionCalls % 100 === 0;

      if (shouldLog) {
        voiceLog("[DAVE ENCRYPT]", {
          call: encryptionCalls,
          inputBytes: packet?.length,
          ready: this.session?.ready,
          protocolVersion: this.protocolVersion,
        });
      }

      try {
        const result = original.call(this, packet);
        if (shouldLog) {
          voiceLog("[DAVE ENCRYPT RESULT]", {
            call: encryptionCalls,
            outputBytes: result?.length,
            stats: this.session?.getEncryptionStats?.(),
          });
        }
        return result;
      } catch (error) {
        console.error("[DAVE ENCRYPT ERROR]", error);
        throw error;
      }
    };
  });

  clearDaveStatusTimer(dave);
  const statusTimer = setInterval(() => {
    const session = dave.session;
    voiceLog("[DAVE STATUS]", {
      protocolVersion: dave.protocolVersion,
      ready: session?.ready,
      status: session?.status,
      ownLeafIndex: session?.ownLeafIndex,
      ciphersuite: session?.ciphersuite,
      reinitializing: dave.reinitializing,
      lastTransitionId: dave.lastTransitionId,
      pendingTransitions: dave.pendingTransitions
        ? [...dave.pendingTransitions.entries()]
        : undefined,
      encryptionStats: session?.getEncryptionStats?.(),
    });
  }, 5000);

  statusTimer.unref?.();
  daveStatusTimers.set(dave, statusTimer);
}

function watchForDaveSession(networking, connection) {
  if (!VOICE_DEBUG || !networking || daveWatchers.has(networking)) return;

  let attempts = 0;
  const maxAttempts = 200; // 10s max fallback window

  const timer = setInterval(() => {
    attempts++;
    const dave = networking.state?.dave;

    if (dave) {
      clearDaveWatcher(networking);
      voiceLog("[DAVE WATCHER] DAVE session detected.");
      installDaveDiagnostics(dave, connection);
      return;
    }

    if (attempts >= maxAttempts) {
      clearDaveWatcher(networking);
      voiceLog("[DAVE WATCHER] Timed out waiting for DAVE session.");
    }
  }, 50);

  timer.unref?.();
  daveWatchers.set(networking, timer);
}

function installVoiceWebSocketDiagnostics(networking, connection) {
  const ws = networking?.state?.ws;
  if (!VOICE_DEBUG || !ws || instrumentedVoiceWebSockets.has(ws)) return;

  instrumentedVoiceWebSockets.add(ws);
  voiceLog("[VOICE WS] Installing diagnostics.");

  ws.on("packet", (packet) => {
    voiceLog("[VOICE WS IN PACKET]", {
      opcode: packet.op,
      dataKeys: packet.d ? Object.keys(packet.d) : [],
    });

    if (packet.op === 24) {
      voiceLog("[DAVE PREPARE EPOCH]", {
        epoch: packet.d?.epoch,
        protocolVersion: packet.d?.protocol_version,
      });
    }

    if (packet?.op === 4) {
      const dave = networking.state?.dave;
      if (dave) {
        installDaveDiagnostics(dave, connection);
      } else {
        watchForDaveSession(networking, connection);
      }
    }
  });

ws.on("binary", (message) => {
    voiceLog("[VOICE WS IN BINARY]", {
      opcode: message?.op,
      payloadBytes: message?.payload?.length,
    });
  });

  wrapMethod(ws, "sendPacket", (original) => {
    return function (packet) {
      voiceLog("[VOICE WS OUT PACKET]", {
        opcode: packet?.op,
        dataKeys:
          packet?.d && typeof packet.d === "object"
            ? Object.keys(packet.d)
            : [],
        transitionId: packet?.d?.transition_id,
      });
      return original.call(this, packet);
    };
  });

wrapMethod(ws, "sendBinaryMessage", (original) => {
    return function (opcode, payload) {
      voiceLog("[VOICE WS OUT BINARY]", {
        opcode,
        payloadBytes: payload?.length,
      });
      return original.call(this, opcode, payload);
    };
  });
}

function installUdpDiagnostics(networking) {
  const socket = networking?.state?.udp?.socket;
  if (!VOICE_DEBUG || !socket || instrumentedUdpSockets.has(socket)) return;

  const originalSend = socket.send;
  if (typeof originalSend !== "function") return;

  instrumentedUdpSockets.add(socket);
  let sendCount = 0;

  socket.send = function (...args) {
    sendCount++;
    const currentCount = sendCount;
    const callbackIndex = args.findIndex((arg) => typeof arg === "function");

    if (currentCount <= 5 || currentCount % 100 === 0) {
      voiceLog("[UDP SEND]", {
        packet: currentCount,
        bytes: args[0]?.length,
        remoteIp: args[1],
        remotePort: args[2],
      });
    }

if (callbackIndex !== -1) {
      const callback = args[callbackIndex];
      args[callbackIndex] = function (error) {
        if (currentCount <= 5 || currentCount % 100 === 0) {
          voiceLog("[UDP CALLBACK]", {
            packet: currentCount,
            error: error?.message ?? null,
            code: error?.code ?? null,
          });
        }
        callback.apply(this, arguments);
      };
    }

    return originalSend.apply(this, args);
  };
}

function installNetworkingDiagnostics(networking, connection) {
  if (!VOICE_DEBUG || !networking) return;

  if (!instrumentedNetworkings.has(networking)) {
    instrumentedNetworkings.add(networking);

    networking.on?.("debug", (message) =>
      voiceLog("[NETWORK INTERNAL]", message),
    );

    networking.on?.("stateChange", (oldState, newState) => {
      voiceLog("[NETWORKING STATE]", {
        oldCode: oldState?.code,
        newCode: newState?.code,
      });

      installVoiceWebSocketDiagnostics(networking, connection);
      installUdpDiagnostics(networking);

      const dave = networking.state?.dave;
      if (dave) {
        clearDaveWatcher(networking);
        installDaveDiagnostics(dave, connection);
      } else {
        watchForDaveSession(networking, connection);
      }
    });

let preparedPackets = 0;
    wrapMethod(networking, "prepareAudioPacket", (original) => {
      return function (opusPacket) {
        const result = original.call(this, opusPacket);
        preparedPackets++;
        if (preparedPackets <= 5 || preparedPackets % 100 === 0) {
          voiceLog("[PREPARE AUDIO]", {
            packet: preparedPackets,
            opusBytes: opusPacket?.length,
            preparedBytes: result?.length,
            rtpVersion: result?.[0] >> 6,
            payloadType: result?.[1] & 0x7f,
          });
        }
        return result;
      };
    });

let dispatchedPackets = 0;
    wrapMethod(networking, "dispatchAudio", (original) => {
      return function (...args) {
        const before = this.state?.packetsPlayed;
        const result = original.apply(this, args);
        dispatchedPackets++;
        if (dispatchedPackets <= 5 || dispatchedPackets % 100 === 0) {
          voiceLog("[DISPATCH AUDIO]", {
            packet: dispatchedPackets,
            result,
            packetsBefore: before,
            packetsAfter: this.state?.packetsPlayed,
          });
        }
        return result;
      };
    });
  }

installVoiceWebSocketDiagnostics(networking, connection);
  installUdpDiagnostics(networking);

  const dave = networking.state?.dave;
  if (dave) {
    clearDaveWatcher(networking);
    installDaveDiagnostics(dave, connection);
  } else {
    watchForDaveSession(networking, connection);
  }
}

function installConnectionDiagnostics(queue) {
  const connection = queue?.connection;
  if (!VOICE_DEBUG || !connection || instrumentedConnections.has(connection)) {
    return;
  }

  instrumentedConnections.add(connection);

connection.on?.("stateChange", (oldState, newState) => {
    voiceLog("[CONNECTION STATE]", {
      oldState: oldState?.status,
      newState: newState?.status,
    });

    if (newState?.status === "destroyed") {
      cleanupConnectionDiagnostics(connection);
      return;
    }

    const networking = newState?.networking || connection.state?.networking;
    if (networking) {
      installNetworkingDiagnostics(networking, connection);
    }
  });

const networking = connection.state?.networking;
  if (networking) {
    installNetworkingDiagnostics(networking, connection);
  }
}

// --------------------------------------------------
// PLAYER EVENTS (SINGLE HANDLER PER EVENT)
// --------------------------------------------------

player.events.on("connection", (queue) => {
  log("[PLAYER CONNECTION EVENT]", queue.guild.id);
  installConnectionDiagnostics(queue);
});

player.events.on("playerStart", (queue, track) => {
  const guildId = queue.guild.id;
  stopAudioMonitor(guildId);

  log("[PLAYBACK START]", {
    time: new Date().toISOString(),
    track: track.title,
    requester: track.requestedBy?.username || "Unknown",
    gapMs: lastTrackFinishedAt ? Date.now() - lastTrackFinishedAt : null,
  });
  lastTrackFinishedAt = null;

  installConnectionDiagnostics(queue);

if (!VOICE_DEBUG) return;

  let elapsed = 0;
  const monitor = setInterval(() => {
    elapsed += 3000;

    const currentConnection = queue.connection;
    const currentNetworking = currentConnection?.state?.networking;
    const dave = currentNetworking?.state?.dave;

voiceLog(`[AUDIO SNAPSHOT ${elapsed}ms]`, {
      guildId,
      track: queue.currentTrack?.title ?? track.title,
      queuePlaying: queue.node?.isPlaying?.(),
      queuePaused: queue.node?.isPaused?.(),
      volume: queue.node?.volume,
      connectionStatus: currentConnection?.state?.status,
      networkingCode: currentNetworking?.state?.code,
      speaking: currentNetworking?.state?.connectionData?.speaking,
      daveProtocolVersion: dave?.protocolVersion,
      daveReady: dave?.session?.ready,
    });

if (!queue.currentTrack || currentConnection?.state?.status === "destroyed") {
      stopAudioMonitor(guildId);
    }
  }, 3000);

monitor.unref?.();
  audioMonitors.set(guildId, monitor);
});

player.events.on("playerFinish", (queue, track) => {
  if (queue?.guild?.id) {
    stopAudioMonitor(queue.guild.id);
  }

  lastTrackFinishedAt = Date.now();
  log("[GAP] FINISHED:", {
    time: new Date(lastTrackFinishedAt).toISOString(),
    track: track?.title,
    remainingTracks: queue?.tracks?.size ?? 0,
    nextTrack: queue?.tracks?.at(0)?.title,
  });
});

player.events.on("playerError", (queue, error, track) => {
  if (queue?.guild?.id) stopAudioMonitor(queue.guild.id);
  console.error("[PLAYER ERROR]", {
    track: track?.title,
    message: error.message,
  });
});

player.events.on("error", (queue, error) => {
  if (queue?.guild?.id) stopAudioMonitor(queue.guild.id);
  console.error("[QUEUE ERROR]", error);
});

player.events.on("emptyQueue", (queue) => {
  if (queue?.guild?.id) stopAudioMonitor(queue.guild.id);
  log("[QUEUE EMPTY]");
});

player.events.on("audioTrackAdd", (queue, track) => {
  log("[TRACK ADDED]", track.title);
});

player.events.on("connectionDestroyed", (queue) => {
  if (queue?.guild?.id) stopAudioMonitor(queue.guild.id);
  cleanupConnectionDiagnostics(queue?.connection);
  log("[CONNECTION DESTROYED]");
});

player.events.on("disconnect", (queue) => {
  if (queue?.guild?.id) stopAudioMonitor(queue.guild.id);
  cleanupConnectionDiagnostics(queue?.connection);
  log("[BOT DISCONNECTED]");
});

player.on("debug", (message) => {
  log("[PLAYER DEBUG]", message);
});

// --------------------------------------------------
// COMMAND HELPERS & HANDLERS
// --------------------------------------------------
function requireActiveTrack(queue, message) {
  if (!queue || !queue.currentTrack) {
    message.reply("There is no music playing.");
    return false;
  }
  return true;
}

function buildHelpEmbed() {
  return new EmbedBuilder()
    .setColor("#5865F2")
    .setTitle("Sieben Bot Commands")
    .setDescription("Here is a list of available commands:")
    .addFields(
      {
        name: "Playback",
        value:
          `\`${PREFIX}play <song name or URL>\` - Play a song or playlist.\n` +
          `\`${PREFIX}pause\` - Pause the current track.\n` +
          `\`${PREFIX}resume\` - Resume playback.`,
      },
      {
        name: "Queue Controls",
        value:
          `\`${PREFIX}skip\` - Skip the currently playing song.\n` +
          `\`${PREFIX}stop\` - Stop playback and clear the queue.\n` +
          `\`${PREFIX}queue\` - Display upcoming tracks.`,
      },
      {
        name: "Loop",
        value:
          `\`${PREFIX}loop off|track|queue\` - Configure repeat mode.`,
      },
      {
        name: "Information",
        value:
          `\`${PREFIX}nowplaying\` / \`${PREFIX}np\` - Show current track.\n` +
          `\`${PREFIX}help\` - Display this help message.`,
      },
    )
    .setFooter({ text: FOOTER_TEXT });
}

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.guild || !message.content.startsWith(PREFIX)) {
    return;
  }

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();
  if (!command) return;

  if (command === "help") {
    return message.reply({ embeds: [buildHelpEmbed()] });
  }

  const queue = player.nodes.get(message.guild.id);

  switch (command) {
    case "pause": {
      if (!requireActiveTrack(queue, message)) return;
      if (queue.node.isPaused()) return message.reply("Playback is already paused.");
      queue.node.pause();
      return message.reply("Playback paused.");
    }

    case "resume": {
      if (!requireActiveTrack(queue, message)) return;
      if (!queue.node.isPaused()) return message.reply("Playback is not paused.");
      queue.node.resume();
      return message.reply("Playback resumed.");
    }

    case "skip": {
      if (!requireActiveTrack(queue, message)) return;
      const skippedTrack = queue.currentTrack.title;
      if (!queue.node.skip()) {
        return message.reply("Unable to skip the current track.");
      }
      return message.reply(`Skipped: **${skippedTrack}**`);
    }

    case "stop": {
      if (!queue) return message.reply("There is no active music queue.");
      stopAudioMonitor(message.guild.id);
      cleanupConnectionDiagnostics(queue.connection);
      queue.delete();
      return message.reply("Playback stopped and queue cleared.");
    }

    case "loop": {
      if (!requireActiveTrack(queue, message)) return;
      const mode = args[0]?.toLowerCase();
      const modes = {
        off: QueueRepeatMode.OFF,
        track: QueueRepeatMode.TRACK,
        song: QueueRepeatMode.TRACK,
        queue: QueueRepeatMode.QUEUE,
      };
      if (!mode || modes[mode] === undefined) {
        return message.reply(
          `Usage: \`${PREFIX}loop off\`, \`${PREFIX}loop track\`, \`${PREFIX}loop queue\``,
        );
      }
      queue.setRepeatMode(modes[mode]);
      const labels = {
        off: "Loop disabled.",
        track: "Repeating current track.",
        song: "Repeating current track.",
        queue: "Repeating entire queue.",
      };
      return message.reply(labels[mode]);
    }

    case "queue": {
      if (!requireActiveTrack(queue, message)) return;
      const tracks = queue.tracks.toArray();
      const upcoming = tracks.slice(0, 10);
      const embed = new EmbedBuilder()
        .setColor("#5865F2")
        .setTitle("Music Queue")
        .addFields(
          { name: "Now Playing", value: `**${queue.currentTrack.title}**` },
          {
            name: "Up Next",
            value: upcoming.length
              ? upcoming.map((track, i) => `**${i + 1}.** ${track.title}`).join("\n")
              : "No upcoming tracks.",
          },
        )
        .setFooter({ text: `${tracks.length} track(s) remaining in queue.` });
      return message.reply({ embeds: [embed] });
    }

    case "nowplaying":
    case "np": {
      if (!requireActiveTrack(queue, message)) return;
      const track = queue.currentTrack;
      const embed = new EmbedBuilder()
        .setColor("#5865F2")
        .setTitle("Now Playing")
        .setDescription(`**[${track.title}](${track.url})**`)
        .addFields(
          { name: "Duration", value: track.duration || "Unknown", inline: true },
          {
            name: "Requested By",
            value: track.requestedBy?.toString() || "Unknown",
            inline: true,
          },
        )
        .setFooter({ text: FOOTER_TEXT });
      if (track.thumbnail) embed.setThumbnail(track.thumbnail);
      return message.reply({ embeds: [embed] });
    }

    case "play": {
      const query = args.join(" ");
      if (!query) return message.reply("Please provide a song name or URL.");

      const channel = message.member?.voice?.channel;
      if (!channel) return message.reply("You must join a voice channel first.");

      try {
        log(`[COMMAND] !play from ${message.author.username}`);
        const searchResult = await player.search(query, {
          requestedBy: message.author,
        });

        if (!searchResult.hasTracks()) {
          return message.reply("No tracks found for that query.");
        }

        await player.play(channel, searchResult, {
          nodeOptions: {
            metadata: { channel: message.channel },
            leaveOnEmpty: true,
            leaveOnEmptyCooldown: 30000,
            leaveOnEnd: false,
            disableFilterer: true,
          },
        });
      } catch (error) {
        console.error("[PLAY COMMAND ERROR]", error);
        await message.reply("An error occurred while trying to play that track.");
      }
      return;
    }

    default:
      return;
  }
});

// --------------------------------------------------
// STARTUP & ERRORS
// --------------------------------------------------

client.once(Events.ClientReady, async () => {
  console.log(`Bot logged in as ${client.user.tag}!`);
  try {
    await loadExtractors();
  } catch (error) {
    console.error("[EXTRACTOR ERROR]", error);
  }
});

client.on("error", (error) => {
  console.error("[DISCORD CLIENT ERROR]", error);
});

client.login(process.env.DISCORD_TOKEN).catch((error) => {
  console.error("[LOGIN ERROR]", error);
});