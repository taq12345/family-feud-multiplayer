import { Server as SocketServer, Socket } from "socket.io";
import { db } from "@workspace/db";
import { roomsTable, chatMessagesTable, usersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { GameState, createGameState, getNextQuestion, serializeGameState, gameplayQuestions } from "./gameState.js";
import { findMatchIndex, normalizeSubmittedAnswer } from "./answerMatcher.js";
import { generateCustomQuestions } from "./questionGenerator.js";
import { creditGuess, creditSteal, creditRoundEnd, creditGameEnd } from "./stats.js";

let ioInstance: SocketServer | null = null;

const gameStates = new Map<string, GameState>();
const answerTimers = new Map<string, ReturnType<typeof setTimeout>>();
const faceoffAnswerTimers = new Map<string, ReturnType<typeof setTimeout>>();
const autoAdvanceTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Per-player disconnect grace timers (keyed by socket.id of the disconnected socket)
const playerDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Records when each socket disconnected (socket.id → timestamp ms)
const playerDisconnectTimes = new Map<string, number>();
// Players removed after grace timeout: name (lowercase) → idle minutes. Cleared on next join attempt.
const kickedPlayers = new Map<string, number>();
// Per-room mutex: prevents concurrent async answer processing for the same room
const answerProcessing = new Map<string, boolean>();

// nickname (lowercase) → socket.id – tracks every connected player across all rooms
const activeNicknames = new Map<string, string>();

/**
 * The public room list, built entirely from in-memory state — no DB query.
 * Used for both the live lobby broadcast and GET /api/rooms, so a home page
 * visit does not wake the database.
 */
export function getLobbyRooms() {
  return Array.from(gameStates.values())
    .filter(s => !s.isSolo)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(s => {
      const host = Array.from(s.players.values()).find(p => p.isHost);
      // After the last round the room stays in "between_rounds" until the host
      // starts a new game, so that counts as finished, not live.
      const gameOver = s.status === "finished" || (s.status === "between_rounds" && s.currentRound >= s.totalRounds);
      const dbStatus = s.status === "waiting" ? "waiting" : gameOver ? "finished" : "playing";
      return {
        id: s.roomId,
        name: s.roomName,
        hostName: host?.name ?? s.createdByName ?? "",
        status: dbStatus,
        playerCount: s.players.size,
        maxPlayers: s.maxPlayers,
        team1Name: s.team1Name,
        team2Name: s.team2Name,
        team1Score: s.team1Score,
        team2Score: s.team2Score,
        currentRound: s.currentRound,
        totalRounds: s.totalRounds,
        customTopic: s.customTopic ?? null,
        createdAt: s.createdAt,
      };
    });
}

export function broadcastLobbyUpdate() {
  if (!ioInstance) return;
  ioInstance.to("lobby").emit("lobby_update", getLobbyRooms());
}

/**
 * Puts a newly created room into memory, so it is in the room list before the
 * host's browser has joined it. Also starts the inactivity timer, so a room
 * nobody ever joins is deleted after ROOM_INACTIVITY_MS instead of lingering.
 */
export function registerCreatedRoom(room: {
  id: string;
  name: string;
  hostName: string;
  team1Name: string;
  team2Name: string;
  totalRounds: number;
  maxPlayers: number;
  createdAt: Date;
}) {
  if (gameStates.has(room.id)) return;
  const state = createGameState(
    room.id, room.name, room.team1Name, room.team2Name, room.totalRounds,
    room.maxPlayers, room.createdAt.toISOString(),
  );
  state.createdByName = room.hostName;
  gameStates.set(room.id, state);
  if (ioInstance) bumpRoomActivity(ioInstance, room.id);
}

export function isNicknameTaken(name: string, excludeSocketId?: string): boolean {
  const existing = activeNicknames.get(name.trim().toLowerCase());
  if (!existing) return false;
  return existing !== excludeSocketId;
}

const PLAYER_DISCONNECT_GRACE_MS = 10 * 60 * 1000; // 10 minutes per-player reconnect window
const ROOM_INACTIVITY_MS = 10 * 60 * 1000; // delete room after 10 minutes of no activity
const FACEOFF_ANSWER_MS = 25 * 1000; // 25 seconds per faceoff guess
const ROUND_ANSWER_MS = 25 * 1000; // 25 seconds per guess

// Per-room inactivity timers — reset on any meaningful game event
const roomInactivityTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearRoomInactivityTimer(roomId: string) {
  const existing = roomInactivityTimers.get(roomId);
  if (existing) {
    clearTimeout(existing);
    roomInactivityTimers.delete(roomId);
  }
}

function bumpRoomActivity(io: SocketServer, roomId: string) {
  const state = gameStates.get(roomId);
  if (!state || state.isSolo) return; // solo rooms self-clean on disconnect
  clearRoomInactivityTimer(roomId);
  const timer = setTimeout(async () => {
    roomInactivityTimers.delete(roomId);
    if (!gameStates.has(roomId)) return; // already deleted
    console.log(`Room ${roomId} deleted due to 10 minutes of inactivity`);
    io.to(roomId).emit("room_deleted", { roomId, reason: "inactivity" });
    await deleteRoomNow(roomId);
  }, ROOM_INACTIVITY_MS);
  roomInactivityTimers.set(roomId, timer);
}

async function deleteRoomNow(roomId: string) {
  clearAutoAdvanceTimer(roomId);
  clearRoomInactivityTimer(roomId);
  const isSoloRoom = gameStates.get(roomId)?.isSolo ?? false;
  gameStates.delete(roomId);
  if (isSoloRoom) {
    console.log(`Cleaned up solo room ${roomId}`);
    return;
  }
  try {
    await db.delete(chatMessagesTable).where(eq(chatMessagesTable.roomId, roomId));
    await db.delete(roomsTable).where(eq(roomsTable.id, roomId));
    console.log(`Deleted empty room ${roomId}`);
    broadcastLobbyUpdate();
  } catch (err) {
    console.error(`Failed to delete room ${roomId}:`, err);
  }
}

function clearPlayerDisconnectTimer(socketId: string) {
  const existing = playerDisconnectTimers.get(socketId);
  if (existing) {
    clearTimeout(existing);
    playerDisconnectTimers.delete(socketId);
  }
}

function clearAnswerTimer(roomId: string) {
  const existing = answerTimers.get(roomId);
  if (existing) {
    clearTimeout(existing);
    answerTimers.delete(roomId);
  }
}

function clearFaceoffAnswerTimer(roomId: string) {
  const existing = faceoffAnswerTimers.get(roomId);
  if (existing) {
    clearTimeout(existing);
    faceoffAnswerTimers.delete(roomId);
  }
}

function clearAutoAdvanceTimer(roomId: string) {
  const existing = autoAdvanceTimers.get(roomId);
  if (existing) {
    clearTimeout(existing);
    autoAdvanceTimers.delete(roomId);
  }
}

const AUTO_ADVANCE_MS = 15 * 1000; // 15 seconds between rounds before auto-advancing

async function advanceToNextRound(io: SocketServer, roomId: string): Promise<string | null> {
  const state = gameStates.get(roomId);
  if (!state || state.status !== "between_rounds") return "Game is not between rounds.";

  // Don't advance if the game is over (last round done or out of questions)
  if (state.currentRound >= state.totalRounds) return "The game is already over.";

  const question = getNextQuestion(state);
  if (!question) return "No more questions available.";

  // Solo rooms: skip faceoff entirely, go straight to playing
  if (state.isSolo) {
    state.usedQuestionIds.add(question.id);
    state.currentQuestion = question;
    state.wrongAnswers = new Set();
    state.correctSubmissionNorms = new Set();
    state.currentRound++;
    state.status = "playing";
    state.revealedAnswers = new Set();
    state.strikes = 0;
    state.roundPoints = 0;
    state.playingTeam = 1;
    state.faceoffWinner = null;
    state.faceoffTimerStartedAt = null;
    state.roundTimerStartedAt = null;
    initPlayingTurn(state, 1);
    startAnswerTimer(io, state, roomId);
    io.to(roomId).emit("game_state", serializeGameState(state));
    return null;
  }

  // Don't advance if a team is empty — the game would freeze at faceoff
  const players = Array.from(state.players.values());
  const team1Count = players.filter(p => p.team === 1).length;
  const team2Count = players.filter(p => p.team === 2).length;
  if (team1Count === 0 || team2Count === 0) {
    return "One team has no players — waiting for someone to join before starting.";
  }

  state.usedQuestionIds.add(question.id);
  state.currentQuestion = question;
  state.wrongAnswers = new Set();
  state.correctSubmissionNorms = new Set();
  state.currentRound++;
  state.status = "faceoff";
  state.revealedAnswers = new Set();
  state.strikes = 0;
  state.roundPoints = 0;
  state.playingTeam = null;
  state.faceoffWinner = null;
  state.roundTimerStartedAt = null;
  initFaceoff(state, state.currentRound % 2 === 1 ? 1 : 2);
  startFaceoffAnswerTimer(io, roomId);

  try {
    await db.update(roomsTable).set({ currentRound: state.currentRound }).where(eq(roomsTable.id, roomId));
  } catch { /* ignore */ }

  io.to(roomId).emit("game_state", serializeGameState(state));
  return null;
}

function scheduleAutoAdvance(io: SocketServer, roomId: string) {
  clearAutoAdvanceTimer(roomId);
  const state = gameStates.get(roomId);
  const startedAt = state?.betweenRoundsStartedAt ?? Date.now();
  const elapsed = Date.now() - startedAt;
  const remaining = Math.max(0, AUTO_ADVANCE_MS - elapsed);
  const timer = setTimeout(async () => {
    autoAdvanceTimers.delete(roomId);
    await advanceToNextRound(io, roomId);
  }, remaining);
  autoAdvanceTimers.set(roomId, timer);
}

async function skipFaceoffRound(io: SocketServer, state: GameState, roomId: string) {
  clearFaceoffAnswerTimer(roomId);
  state.faceoffDesignatedPlayerId = null;
  state.faceoffTurn = null;
  if (state.currentQuestion) {
    state.revealedAnswers = new Set(state.currentQuestion.answers.map((_, idx) => idx));
  }
  state.status = "between_rounds";
  state.betweenRoundsStartedAt = Date.now();
  state.faceoffTimerStartedAt = null;
  state.roundTimerStartedAt = null;
  const canonicalAnswers = state.currentQuestion
    ? state.currentQuestion.answers.map((a, i) => ({ index: i, text: a.text, points: a.points }))
    : null;
  io.to(roomId).emit("faceoff_no_winner", { canonicalAnswers });
  io.to(roomId).emit("game_state", serializeGameState(state));

  if (state.currentRound < state.totalRounds) {
    scheduleAutoAdvance(io, roomId);
  } else {
    // Final round ended as a skipped faceoff — still credit the overall game winner.
    creditGameEnd(state).catch(() => {});
    broadcastLobbyUpdate();
  }
}

function startFaceoffAnswerTimer(io: SocketServer, roomId: string) {
  clearFaceoffAnswerTimer(roomId);
  const _state = gameStates.get(roomId);
  if (_state) _state.faceoffTimerStartedAt = Date.now();
  const timer = setTimeout(async () => {
    faceoffAnswerTimers.delete(roomId);
    const state = gameStates.get(roomId);
    if (!state || state.status !== "faceoff" || !state.faceoffDesignatedPlayerId) return;
    const player = state.players.get(state.faceoffDesignatedPlayerId);
    if (!player) return;
    const teamName = player.team === 1 ? state.team1Name : state.team2Name;

    console.log(`${player.name} (${teamName}) failed to submit answer in time [game_mode=${state.isSolo ? "solo" : "multiplayer"}]`);
    io.to(roomId).emit("answer_wrong", {
      playerName: player.name,
      team: player.team,
      answer: "(no answer in time)",
    });
    creditGuess(state, player, "wrong").catch(() => {});

    state.faceoffUsedPlayerIds.add(player.id);
    state.faceoffAttempts++;

    if (state.faceoffAttempts >= 4) {
      await skipFaceoffRound(io, state, roomId);
      return;
    }

    const nextTeam: 1 | 2 = player.team === 1 ? 2 : 1;
    state.faceoffTurn = nextTeam;
    state.faceoffDesignatedPlayerId = pickDesignatedPlayer(state, nextTeam);
    if (!state.faceoffDesignatedPlayerId) {
      // Next team has no players — skip the faceoff instead of freezing
      await skipFaceoffRound(io, state, roomId);
      return;
    }
    startFaceoffAnswerTimer(io, roomId);
    io.to(roomId).emit("game_state", serializeGameState(state));
  }, FACEOFF_ANSWER_MS);
  faceoffAnswerTimers.set(roomId, timer);
}

function getLastGuesser(state: GameState, team: 1 | 2): string | null {
  return team === 1 ? state.lastGuesserTeam1 : state.lastGuesserTeam2;
}

function setLastGuesser(state: GameState, team: 1 | 2, playerId: string | null) {
  if (team === 1) state.lastGuesserTeam1 = playerId;
  else state.lastGuesserTeam2 = playerId;
}

function pickDesignatedPlayer(state: GameState, team: 1 | 2): string | null {
  const teamPlayers = Array.from(state.players.values()).filter(p => p.team === team);
  if (teamPlayers.length === 0) return null;
  // Single-player team — no rotation possible
  if (teamPlayers.length === 1) {
    setLastGuesser(state, team, teamPlayers[0].id);
    return teamPlayers[0].id;
  }
  const lastId = getLastGuesser(state, team);
  // Exclude both within-round used players AND the cross-round last guesser
  const excluded = new Set([...state.faceoffUsedPlayerIds, ...(lastId ? [lastId] : [])]);
  const eligible = teamPlayers.filter(p => !excluded.has(p.id));
  if (eligible.length > 0) {
    setLastGuesser(state, team, eligible[0].id);
    return eligible[0].id;
  }
  // All excluded by combined set — clear within-round tracking, still skip cross-round last
  for (const p of teamPlayers) state.faceoffUsedPlayerIds.delete(p.id);
  const eligible2 = teamPlayers.filter(p => p.id !== lastId);
  if (eligible2.length > 0) {
    setLastGuesser(state, team, eligible2[0].id);
    return eligible2[0].id;
  }
  // Only the last guesser remains (edge case) — pick them anyway
  setLastGuesser(state, team, teamPlayers[0].id);
  return teamPlayers[0].id;
}

function initFaceoff(state: GameState, startingTeam: 1 | 2) {
  state.faceoffTurn = startingTeam;
  state.faceoffUsedPlayerIds = new Set();
  state.faceoffAttempts = 0;
  state.faceoffDesignatedPlayerId = pickDesignatedPlayer(state, startingTeam);
}

function pickPlayingDesignatedPlayer(state: GameState, team: 1 | 2): string | null {
  const teamPlayers = Array.from(state.players.values()).filter(p => p.team === team);
  if (teamPlayers.length === 0) return null;
  const eligible = teamPlayers.filter(p => !state.playingUsedPlayerIds.has(p.id));
  if (eligible.length > 0) {
    setLastGuesser(state, team, eligible[0].id);
    return eligible[0].id;
  }
  // All used — reset rotation, but skip whoever just went to avoid an immediate repeat
  const lastId = getLastGuesser(state, team);
  state.playingUsedPlayerIds = new Set();
  const eligible2 = teamPlayers.filter(p => p.id !== lastId);
  const picked = eligible2.length > 0 ? eligible2[0].id : (teamPlayers[0]?.id ?? null);
  if (picked) setLastGuesser(state, team, picked);
  return picked;
}

function initPlayingTurn(state: GameState, team: 1 | 2, excludePlayerId?: string) {
  const lastId = getLastGuesser(state, team);
  state.playingUsedPlayerIds = new Set();
  if (excludePlayerId) state.playingUsedPlayerIds.add(excludePlayerId);
  // Also pre-exclude the cross-round last guesser so they don't go first this round either
  if (lastId && lastId !== excludePlayerId) state.playingUsedPlayerIds.add(lastId);
  state.playingDesignatedPlayerId = pickPlayingDesignatedPlayer(state, team);
}

function rotatePlayingDesignatedPlayer(state: GameState) {
  if (!state.playingDesignatedPlayerId) return;
  const currentPlayer = state.players.get(state.playingDesignatedPlayerId);
  if (!currentPlayer) return;
  state.playingUsedPlayerIds.add(state.playingDesignatedPlayerId);
  state.playingDesignatedPlayerId = pickPlayingDesignatedPlayer(state, currentPlayer.team);
}

function initStealTurn(state: GameState, stealTeam: 1 | 2) {
  const stealPlayers = Array.from(state.players.values()).filter(p => p.team === stealTeam);
  state.playingUsedPlayerIds = new Set();
  if (stealPlayers.length <= 1) {
    const picked = stealPlayers[0]?.id ?? null;
    if (picked) setLastGuesser(state, stealTeam, picked);
    state.playingDesignatedPlayerId = picked;
    return;
  }
  const lastId = getLastGuesser(state, stealTeam);
  const eligible = stealPlayers.filter(p => p.id !== lastId);
  const picked = eligible.length > 0 ? eligible[0].id : stealPlayers[0].id;
  setLastGuesser(state, stealTeam, picked);
  state.playingDesignatedPlayerId = picked;
}

function startAnswerTimer(io: SocketServer, state: GameState, roomId: string) {
  clearAnswerTimer(roomId);
  state.roundTimerStartedAt = Date.now();
  const timer = setTimeout(async () => {
    const current = gameStates.get(roomId);
    if (!current || (current.status !== "playing" && current.status !== "stealing") || !current.currentQuestion) return;

    // Use the designated player for the "no answer" attribution
    const designatedPlayer = current.playingDesignatedPlayerId
      ? current.players.get(current.playingDesignatedPlayerId) ?? null
      : null;

    if (designatedPlayer) {
      const teamName = designatedPlayer.team === 1 ? current.team1Name : current.team2Name;
      console.log(`${designatedPlayer.name} (${teamName}) failed to submit answer in time [game_mode=${current.isSolo ? "solo" : "multiplayer"}]`);
      io.to(roomId).emit("answer_wrong", {
        playerName: designatedPlayer.name,
        team: designatedPlayer.team,
        answer: "(no answer in time)",
      });
      creditGuess(current, designatedPlayer, "wrong").catch(() => {});
    }

    if (current.status === "playing") {
      current.strikes++;
      io.to(roomId).emit("strike", { strikes: current.strikes });

      if (current.strikes >= 3) {
        // Solo: no steal — end the round immediately for team 1
        if (current.isSolo) {
          await endRound(io, current, roomId, 1);
          return;
        }
        // Do NOT rotate before transitioning to steal — lastGuesserTeam must stay
        // pointing at the player who actually made the final (3rd) guess.
        current.status = "stealing";
        current.strikes = 0;
        const stealingTeam = current.playingTeam === 1 ? 2 : 1;
        initStealTurn(current, stealingTeam);
        if (!current.playingDesignatedPlayerId) {
          // Steal team is empty — playing team wins immediately
          await endRound(io, current, roomId, current.playingTeam as 1 | 2);
          return;
        }
        io.to(roomId).emit("steal_chance", { team: stealingTeam });
        startAnswerTimer(io, current, roomId);
        io.to(roomId).emit("game_state", serializeGameState(current));
      } else {
        rotatePlayingDesignatedPlayer(current);
        startAnswerTimer(io, current, roomId);
        io.to(roomId).emit("game_state", serializeGameState(current));
      }
    } else if (current.status === "stealing") {
      await endRound(io, current, roomId, current.playingTeam!);
    }
  }, ROUND_ANSWER_MS);
  answerTimers.set(roomId, timer);
}

export function setupSocketHandlers(io: SocketServer) {
  ioInstance = io;

  io.on("connection", (socket: Socket) => {
    console.log("Client connected:", socket.id);

    socket.on("join_lobby", () => {
      socket.join("lobby");
    });

    socket.on("leave_lobby", () => {
      socket.leave("lobby");
    });

    socket.on("join_room", async ({ roomId, playerName, team }: { roomId: string; playerName: string; team: 1 | 2 }) => {
      const trimmedPlayerName = playerName.trim();
      if (!trimmedPlayerName || trimmedPlayerName.length > 16) {
        socket.emit("join_rejected", { reason: "Nickname must be 16 characters or fewer." });
        return;
      }

      // Load game state early — needed for reconnect detection
      if (!gameStates.has(roomId)) {
        try {
          const [room] = await db.select().from(roomsTable).where(eq(roomsTable.id, roomId));
          if (room) {
            const state = createGameState(
              roomId, room.name, room.team1Name, room.team2Name, room.totalRounds,
              room.maxPlayers, room.createdAt.toISOString(),
            );
            gameStates.set(roomId, state);
          }
        } catch (err) {
          console.error("Failed to load room:", err);
        }
      }

      const state = gameStates.get(roomId);

      // Backward-compatible hydration: older in-memory states may not have roomName yet.
      if (state && !state.roomName) {
        try {
          const [room] = await db.select().from(roomsTable).where(eq(roomsTable.id, roomId));
          if (room?.name) state.roomName = room.name;
        } catch {
          // ignore; client will show fallback label
        }
      }

      // Check if this player was previously kicked due to inactivity
      const nameKey = trimmedPlayerName.toLowerCase();
      if (kickedPlayers.has(nameKey)) {
        const idleMinutes = kickedPlayers.get(nameKey)!;
        kickedPlayers.delete(nameKey);
        socket.emit("kicked_inactive", { idleMinutes });
        return;
      }

      // Detect reconnection: same player name already holds a slot in this room.
      // First check activeNicknames (covers active sessions); if that's empty (cleared on
      // disconnect), fall back to scanning state.players by name so we still recognise the
      // returning player and avoid inserting a duplicate entry.
      let existingSocketId = activeNicknames.get(nameKey) ?? null;
      let existingPlayer = existingSocketId && state ? (state.players.get(existingSocketId) ?? null) : null;

      if (!existingPlayer && state) {
        for (const [sid, p] of state.players.entries()) {
          if (p.name.trim().toLowerCase() === nameKey) {
            existingPlayer = p;
            existingSocketId = sid;
            break;
          }
        }
      }

      const isReconnect = !!existingPlayer;

      if (!isReconnect) {
        // Normal join: reject if nickname is taken by a different active session
        if (isNicknameTaken(trimmedPlayerName, socket.id)) {
          socket.emit("join_rejected", { reason: `Nickname "${trimmedPlayerName}" is already in use by another player.` });
          return;
        }
      }

      // Point the nickname to the new socket
      activeNicknames.set(nameKey, socket.id);

      socket.join(roomId);
      socket.data.roomId = roomId;
      socket.data.playerName = trimmedPlayerName;
      socket.data.team = team;

      if (isReconnect && existingSocketId && state && existingPlayer) {
        // ── Reconnection path ────────────────────────────────────────────
        // Cancel the per-player grace timer so they aren't removed later
        clearPlayerDisconnectTimer(existingSocketId);

        // Swap the old socket ID for the new one in the player map
        state.players.delete(existingSocketId);
        existingPlayer.id = socket.id;
        state.players.set(socket.id, existingPlayer);

        // Keep designation fields in sync with the new socket ID
        if (state.faceoffDesignatedPlayerId === existingSocketId) {
          state.faceoffDesignatedPlayerId = socket.id;
        }
        if (state.playingDesignatedPlayerId === existingSocketId) {
          state.playingDesignatedPlayerId = socket.id;
        }
        // Keep cross-round last-guesser tracking in sync with the new socket ID
        if (state.lastGuesserTeam1 === existingSocketId) {
          state.lastGuesserTeam1 = socket.id;
        }
        if (state.lastGuesserTeam2 === existingSocketId) {
          state.lastGuesserTeam2 = socket.id;
        }

        console.log(`${trimmedPlayerName} reconnected to ${roomId} (${existingSocketId} → ${socket.id})`);

        // Re-sync state to the reconnecting socket only.
        // Chat history is served from in-memory cache — no DB query needed.
        socket.emit("chat_history", state.chatHistory);
        socket.emit("game_state", serializeGameState(state));
        // Intentionally NOT bumping activity on reconnect — an automatic socket
        // reconnect is not meaningful user action and must not reset the inactivity
        // timer (an idle host cycling connections would keep the room alive forever).
        // Don't broadcast player_joined — from everyone else's perspective they never left
        return;
      }

      // ── Normal (first-time) join path ────────────────────────────────
      if (state) {
        const isHost = !Array.from(state.players.values()).some(p => p.isHost);

        // Look up the registered user's avatar (if any) by their permanent
        // nickname so it can be shown next to their name in the game UI.
        // Guests don't have a row here → avatarUrl stays null.
        let avatarUrl: string | null = null;
        try {
          const [u] = await db
            .select({ avatarUrl: usersTable.avatarUrl })
            .from(usersTable)
            .where(eq(usersTable.nicknameLower, nameKey))
            .limit(1);
          avatarUrl = u?.avatarUrl ?? null;
        } catch {
          // ignore — non-fatal, name-only display is fine
        }

        state.players.set(socket.id, {
          id: socket.id,
          name: trimmedPlayerName,
          team,
          isHost,
          contributedPoints: 0,
          avatarUrl,
        });

        // Track permanent participant roster for stats (never shrinks during play).
        state.allParticipants.set(nameKey, { name: trimmedPlayerName, team });

        await db.update(roomsTable)
          .set({ playerCount: state.players.size })
          .where(eq(roomsTable.id, roomId));
        broadcastLobbyUpdate();

        // Chat history is served from in-memory cache — no DB query needed.
        // Note: rooms hydrated after a server restart start with empty chat history; this is acceptable.
        socket.emit("chat_history", state.chatHistory);

        // If a player joins into a between_rounds room and their team was empty (which
        // caused endRound to fire without scheduling auto-advance, or the timer already
        // fired while the team was empty), reschedule so the game can unblock.
        if (
          state.status === "between_rounds" &&
          state.currentRound < state.totalRounds &&
          !autoAdvanceTimers.has(roomId)
        ) {
          scheduleAutoAdvance(io, roomId);
        }

        io.to(roomId).emit("game_state", serializeGameState(state));
        io.to(roomId).emit("player_joined", { playerName: trimmedPlayerName, team });
        bumpRoomActivity(io, roomId);
      }
    });

    socket.on("start_game", async ({ roomId }: { roomId: string }) => {
      const state = gameStates.get(roomId);
      if (!state) return;
      const player = state.players.get(socket.id);
      if (!player?.isHost) return;

      try {
        await db.update(roomsTable).set({ status: "playing" }).where(eq(roomsTable.id, roomId));
      } catch { /* non-fatal — game state is in memory */ }
      bumpRoomActivity(io, roomId);

      const question = getNextQuestion(state);
      if (!question) return;

      state.usedQuestionIds.add(question.id);
      state.currentQuestion = question;
      state.wrongAnswers = new Set();
      state.correctSubmissionNorms = new Set();
      state.currentRound = 1;
      state.status = "faceoff";
      state.revealedAnswers = new Set();
      state.strikes = 0;
      state.roundPoints = 0;
      state.playingTeam = null;
      state.faceoffWinner = null;
      initFaceoff(state, 1);
      startFaceoffAnswerTimer(io, roomId);

      io.to(roomId).emit("game_state", serializeGameState(state));
      // After the status change, so the home page shows the room as live.
      broadcastLobbyUpdate();
    });

    const customQuestionsInFlight = new Set<string>();
    // Track rooms where the host cancelled generation while the AI was still running
    const customQuestionsCancelled = new Set<string>();

    socket.on("cancel_custom_questions", ({ roomId }: { roomId: string }) => {
      const state = gameStates.get(roomId);
      if (!state) return;
      const player = state.players.get(socket.id);
      if (!player?.isHost) return;
      if (customQuestionsInFlight.has(roomId)) {
        customQuestionsCancelled.add(roomId);
      }
    });

    socket.on("create_solo_game", async ({ playerName, rounds = 4, topic }: { playerName: string; rounds?: number; topic?: string }) => {
      const trimmedName = (playerName ?? "").trim();
      if (!trimmedName || trimmedName.length > 16) {
        socket.emit("solo_game_error", { message: "Nickname must be 1–16 characters." });
        return;
      }
      // For solo games, allow the same nickname to start multiple games (e.g., different browser tabs).
      // No nickname uniqueness check needed since solo games are per-player and transient.
      // Just clear any old nickname entry for this socket to avoid stale references.
      const nameKey = trimmedName.toLowerCase();
      const existingSocketId = activeNicknames.get(nameKey);
      if (existingSocketId && existingSocketId !== socket.id) {
        // Different socket, different session — that's fine for solo. Just overwrite.
      }

      const numRounds = Math.min(Math.max(rounds, 2), 10);
      const roomId = `solo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const state = createGameState(roomId, "Solo Play", "You", "CPU", numRounds);
      state.isSolo = true;

      const soloPlayer: import("./gameState.js").Player = {
        id: socket.id,
        name: trimmedName,
        team: 1,
        isHost: true,
        contributedPoints: 0,
        // Avatar decoration must never block starting a game. The authenticated
        // user's profile is still available to the client through Clerk.
        avatarUrl: null,
      };
      state.players.set(socket.id, soloPlayer);

      if (topic) {
        const trimmedTopic = topic.trim();
        if (trimmedTopic.length < 2) {
          socket.emit("solo_game_error", { message: "Please enter a valid topic (at least 2 characters)." });
          return;
        }

        const result = await generateCustomQuestions(trimmedTopic, numRounds);
        if (!result.valid) {
          socket.emit("solo_game_error", { message: result.reason });
          return;
        }

        if (result.questions.length !== numRounds) {
          socket.emit("solo_game_error", {
            message: `Expected ${numRounds} questions but only ${result.questions.length} were generated. Please try again.`,
          });
          return;
        }

        state.questions = result.questions;
      }

      const question = getNextQuestion(state);
      if (!question) {
        socket.emit("solo_game_error", { message: "No questions available." });
        return;
      }
      state.usedQuestionIds.add(question.id);
      state.currentQuestion = question;
      state.currentRound = 1;
      state.status = "playing";
      state.playingTeam = 1;
      state.faceoffTimerStartedAt = null;
      initPlayingTurn(state, 1);

      gameStates.set(roomId, state);
      socket.join(roomId);
      socket.data.roomId = roomId;
      socket.data.playerName = trimmedName;
      activeNicknames.set(trimmedName.toLowerCase(), socket.id);

      socket.emit("solo_game_created", { roomId });
      startAnswerTimer(io, state, roomId);
      socket.emit("game_state", serializeGameState(state));
      console.log(`Solo game created: ${roomId} for ${trimmedName}`);
    });

    socket.on("generate_custom_questions", async ({ roomId, topic }: { roomId: string; topic: string }) => {
      const state = gameStates.get(roomId);
      if (!state) return;
      const player = state.players.get(socket.id);
      if (!player?.isHost) return;
      if (state.status !== "waiting") return;

      if (customQuestionsInFlight.has(roomId)) {
        socket.emit("custom_questions_error", { message: "Questions are already being generated for this room. Please wait." });
        return;
      }

      const trimmedTopic = topic?.trim();
      if (!trimmedTopic || trimmedTopic.length < 2) {
        socket.emit("custom_questions_error", { message: "Please enter a valid topic (at least 2 characters)." });
        return;
      }

      customQuestionsCancelled.delete(roomId);
      customQuestionsInFlight.add(roomId);
      let result: Awaited<ReturnType<typeof generateCustomQuestions>>;
      try {
        result = await generateCustomQuestions(trimmedTopic, state.totalRounds);
      } finally {
        customQuestionsInFlight.delete(roomId);
      }

      // If the host cancelled while we were generating, discard the result silently
      if (customQuestionsCancelled.has(roomId)) {
        customQuestionsCancelled.delete(roomId);
        return;
      }

      if (!result.valid) {
        socket.emit("custom_questions_error", { message: result.reason });
        return;
      }

      // Re-validate room state after async AI call (race condition guard)
      const freshState = gameStates.get(roomId);
      if (!freshState) return;
      const freshPlayer = freshState.players.get(socket.id);
      if (!freshPlayer?.isHost) return;
      if (freshState.status !== "waiting") return;

      // Ensure both teams still have players — someone may have left during generation
      const playersAfter = Array.from(freshState.players.values());
      const team1After = playersAfter.filter(p => p.team === 1).length;
      const team2After = playersAfter.filter(p => p.team === 2).length;
      if (team1After === 0 || team2After === 0) {
        socket.emit("custom_questions_error", { message: "A team is now empty. Wait for players to join before starting." });
        return;
      }

      // Safety guard: require exactly totalRounds valid questions before proceeding
      if (result.questions.length !== freshState.totalRounds) {
        socket.emit("custom_questions_error", {
          message: `Expected ${freshState.totalRounds} questions but only ${result.questions.length} were generated. Please try again.`,
        });
        return;
      }

      // Overwrite the question pool with AI-generated questions
      freshState.questions = result.questions;
      // Capped so an oversized topic can't bloat the room list sent to every home page.
      freshState.customTopic = trimmedTopic.slice(0, 80);
      freshState.usedQuestionIds = new Set();

      // Auto-start — same logic as start_game
      try {
        await db.update(roomsTable).set({ status: "playing" }).where(eq(roomsTable.id, roomId));
      } catch { /* non-fatal — game state is in memory */ }

      const question = getNextQuestion(freshState);
      if (!question) {
        socket.emit("custom_questions_error", { message: "Could not start the game with generated questions. Please try again." });
        return;
      }

      freshState.usedQuestionIds.add(question.id);
      freshState.currentQuestion = question;
      freshState.wrongAnswers = new Set();
      freshState.correctSubmissionNorms = new Set();
      freshState.currentRound = 1;
      freshState.status = "faceoff";
      freshState.revealedAnswers = new Set();
      freshState.strikes = 0;
      freshState.roundPoints = 0;
      freshState.playingTeam = null;
      freshState.faceoffWinner = null;
      initFaceoff(freshState, 1);
      startFaceoffAnswerTimer(io, roomId);

      io.to(roomId).emit("game_state", serializeGameState(freshState));
      // After the status change, so the home page shows the room as live.
      broadcastLobbyUpdate();
    });

    socket.on("restart_game", async ({ roomId }: { roomId: string }) => {
      const state = gameStates.get(roomId);
      if (!state) return;
      const player = state.players.get(socket.id);
      if (!player?.isHost) return;
      if (state.status !== "between_rounds" || state.currentRound < state.totalRounds) return;

      // Cancel any active timers so they don't fire into the waiting state
      clearFaceoffAnswerTimer(roomId);
      clearAnswerTimer(roomId);
      clearAutoAdvanceTimer(roomId);
      bumpRoomActivity(io, roomId);

      // Reshuffle standard questions, placing previously-used ones at the back.
      // Always reverts to the standard survey pool (AI-generated questions are not kept).
      const previouslyUsed = new Set(state.usedQuestionIds);
      function shuffle<T>(arr: T[]): T[] {
        const a = [...arr];
        for (let i = a.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
      }
      const freshQuestions = gameplayQuestions.filter(q => !previouslyUsed.has(q.id));
      const staleQuestions = gameplayQuestions.filter(q => previouslyUsed.has(q.id));
      state.questions = [...shuffle(freshQuestions), ...shuffle(staleQuestions)];
      state.customTopic = null;
      state.usedQuestionIds = new Set();

      // Reset all game state to initial "waiting" values — players keep their teams
      state.team1Score = 0;
      state.team2Score = 0;
      state.players.forEach(p => { p.contributedPoints = 0; });
      // Rebuild allParticipants from the current live players so a new game
      // starts with a clean slate (no stale names from the previous game).
      state.allParticipants = new Map(
        Array.from(state.players.values()).map(p => [p.name.toLowerCase(), { name: p.name, team: p.team }])
      );
      state.status = "waiting";
      state.currentRound = 0;
      state.currentQuestion = null;
      state.revealedAnswers = new Set();
      state.roundPoints = 0;
      state.strikes = 0;
      state.wrongAnswers = new Set();
      state.correctSubmissionNorms = new Set();
      state.playingTeam = null;
      state.faceoffWinner = null;
      state.faceoffTurn = null;
      state.faceoffDesignatedPlayerId = null;
      state.faceoffUsedPlayerIds = new Set();
      state.faceoffAttempts = 0;
      state.playingDesignatedPlayerId = null;
      state.playingUsedPlayerIds = new Set();
      state.betweenRoundsStartedAt = null;
      state.faceoffTimerStartedAt = null;
      state.roundTimerStartedAt = null;
      state.lastGuesserTeam1 = null;
      state.lastGuesserTeam2 = null;

      try {
        await db.update(roomsTable)
          .set({ status: "waiting", team1Score: 0, team2Score: 0, currentRound: 0 })
          .where(eq(roomsTable.id, roomId));
      } catch { /* non-fatal — game state is in memory */ }

      io.to(roomId).emit("game_state", serializeGameState(state));
      broadcastLobbyUpdate();
    });

    socket.on("faceoff_answer", async ({ roomId, answer }: { roomId: string; answer: string }) => {
      const state = gameStates.get(roomId);
      if (!state || state.status !== "faceoff" || !state.currentQuestion) return;
      if (state.faceoffDesignatedPlayerId !== socket.id) return;
      const player = state.players.get(socket.id);
      if (!player) return;
    const teamName = player.team === 1 ? state.team1Name : state.team2Name;
    console.log(`${player.name} (${teamName}) submitted answer ${answer} [game_mode=${state.isSolo ? "solo" : "multiplayer"}]`);

      // Mutex: reject if another answer is already being processed for this room
      if (answerProcessing.get(roomId)) return;
      answerProcessing.set(roomId, true);

      try {
        // Clear the per-player faceoff timer immediately so it cannot fire during the async AI call
        clearFaceoffAnswerTimer(roomId);
        bumpRoomActivity(io, roomId);

        // Reject immediately if this answer was already used (wrong or correct) this round.
        // Use the same full normalizer as the answer matcher so the key is always consistent.
        const normSub = normalizeSubmittedAnswer(answer);
        if (normSub && state.wrongAnswers.has(normSub)) {
          io.to(roomId).emit("answer_wrong", { playerName: player.name, team: player.team, answer });
          state.faceoffUsedPlayerIds.add(socket.id);
          state.faceoffAttempts++;
          if (state.faceoffAttempts >= 4) {
            await skipFaceoffRound(io, state, roomId);
          } else {
            const nextTeam: 1 | 2 = player.team === 1 ? 2 : 1;
            state.faceoffTurn = nextTeam;
            state.faceoffDesignatedPlayerId = pickDesignatedPlayer(state, nextTeam);
            startFaceoffAnswerTimer(io, roomId);
            io.to(roomId).emit("game_state", serializeGameState(state));
          }
          return;
        }

        const question = state.currentQuestion.question;
        const answers = state.currentQuestion.answers;
        const matchIndex = await findMatchIndex(answer, answers, question, state.revealedAnswers);

        // Re-validate state after async work: another event could have changed status
        if (state.status !== "faceoff" || state.faceoffDesignatedPlayerId !== socket.id) return;

        if (matchIndex !== -1 && !state.revealedAnswers.has(matchIndex)) {
          state.faceoffDesignatedPlayerId = null;
          state.faceoffTurn = null;
          state.revealedAnswers.add(matchIndex);
          const ns = normalizeSubmittedAnswer(answer);
          if (ns) {
            state.correctSubmissionNorms.add(ns);
            state.wrongAnswers.add(ns); // block any re-guess of the same word
          }
          const pts = state.currentQuestion.answers[matchIndex].points;
          player.contributedPoints = (player.contributedPoints ?? 0) + pts;
          state.faceoffWinner = player.team;
          state.playingTeam = player.team;
          state.roundPoints += pts;
          state.status = "playing";
          state.faceoffTimerStartedAt = null;
          initPlayingTurn(state, player.team, player.id);

          io.to(roomId).emit("answer_correct", {
            playerName: player.name,
            team: player.team,
            answerIndex: matchIndex,
            answerText: state.currentQuestion.answers[matchIndex].text,
            playedAnswer: answer,
            points: pts,
            contributedPoints: player.contributedPoints,
          });
          creditGuess(state, player, "correct", pts).catch(() => {});
          startAnswerTimer(io, state, roomId);
          io.to(roomId).emit("game_state", serializeGameState(state));
        } else {
          if (normSub) state.wrongAnswers.add(normSub);
          io.to(roomId).emit("answer_wrong", { playerName: player.name, team: player.team, answer });
          creditGuess(state, player, "wrong").catch(() => {});
          state.faceoffUsedPlayerIds.add(socket.id);
          state.faceoffAttempts++;

          if (state.faceoffAttempts >= 4) {
            await skipFaceoffRound(io, state, roomId);
          } else {
            const nextTeam: 1 | 2 = player.team === 1 ? 2 : 1;
            state.faceoffTurn = nextTeam;
            state.faceoffDesignatedPlayerId = pickDesignatedPlayer(state, nextTeam);
            startFaceoffAnswerTimer(io, roomId);
            io.to(roomId).emit("game_state", serializeGameState(state));
          }
        }
      } finally {
        answerProcessing.delete(roomId);
      }
    });

    socket.on("submit_answer", async ({ roomId, answer }: { roomId: string; answer: string }) => {
      const state = gameStates.get(roomId);
      if (!state || (state.status !== "playing" && state.status !== "stealing") || !state.currentQuestion) return;
      const player = state.players.get(socket.id);
      if (!player) return;
    const teamName = player.team === 1 ? state.team1Name : state.team2Name;
    console.log(`${player.name} (${teamName}) submitted answer ${answer} [game_mode=${state.isSolo ? "solo" : "multiplayer"}]`);
      if (state.status === "playing" && player.team !== state.playingTeam) return;
      if (state.status === "stealing" && player.team === state.playingTeam) return;
      // Only the designated player may answer
      if (state.playingDesignatedPlayerId !== socket.id) return;

      // Mutex: reject if another answer is already being processed for this room
      if (answerProcessing.get(roomId)) return;
      answerProcessing.set(roomId, true);

      clearAnswerTimer(roomId);
      bumpRoomActivity(io, roomId);

      try {
        // Broadcast the steal guess to all players immediately (before AI processing)
        if (state.status === "stealing") {
          io.to(roomId).emit("steal_guess", { playerName: player.name, answer });
        }

        // Reject immediately if this answer was already used (wrong or correct) this round.
        const normSub = normalizeSubmittedAnswer(answer);
        if (normSub && state.wrongAnswers.has(normSub)) {
          if (state.status === "playing") {
            io.to(roomId).emit("answer_wrong", { playerName: player.name, team: player.team, answer });
            creditGuess(state, player, "wrong").catch(() => {});
            state.strikes++;
            io.to(roomId).emit("strike", { strikes: state.strikes });
            if (state.strikes >= 3) {
              // Solo: no steal — end the round immediately
              if (state.isSolo) {
                await endRound(io, state, roomId, 1);
                return;
              }
              // Do NOT rotate before transitioning to steal — lastGuesserTeam must stay
              // pointing at the player who actually made the final (3rd) guess.
              state.status = "stealing";
              state.strikes = 0;
              const stealingTeam = state.playingTeam === 1 ? 2 : 1;
              initStealTurn(state, stealingTeam);
              io.to(roomId).emit("steal_chance", { team: stealingTeam });
              startAnswerTimer(io, state, roomId);
              io.to(roomId).emit("game_state", serializeGameState(state));
            } else {
              rotatePlayingDesignatedPlayer(state);
              startAnswerTimer(io, state, roomId);
              io.to(roomId).emit("game_state", serializeGameState(state));
            }
          } else if (state.status === "stealing") {
            io.to(roomId).emit("answer_wrong", { playerName: player.name, team: player.team, answer });
            creditGuess(state, player, "wrong").catch(() => {});
            await endRound(io, state, roomId, state.playingTeam!);
          }
          return;
        }

        const statusBeforeAwait = state.status;
        const question = state.currentQuestion.question;
        const answers = state.currentQuestion.answers;
        const matchIndex = await findMatchIndex(answer, answers, question, state.revealedAnswers);

        // Re-validate state after async work — reject if status changed or answer was already revealed
        if (state.status !== statusBeforeAwait) return;
        if (matchIndex !== -1 && state.revealedAnswers.has(matchIndex)) return;

        if (matchIndex !== -1) {
          state.revealedAnswers.add(matchIndex);
          const ns = normalizeSubmittedAnswer(answer);
          if (ns) {
            state.correctSubmissionNorms.add(ns);
            state.wrongAnswers.add(ns); // block any re-guess of the same word
          }
          const pts = state.currentQuestion.answers[matchIndex].points;
          player.contributedPoints = (player.contributedPoints ?? 0) + pts;
          state.roundPoints += pts;

          io.to(roomId).emit("answer_correct", {
            playerName: player.name,
            team: player.team,
            answerIndex: matchIndex,
            answerText: state.currentQuestion.answers[matchIndex].text,
            playedAnswer: answer,
            points: pts,
            contributedPoints: player.contributedPoints,
          });
          if (state.status === "stealing") {
            creditSteal(state, player, pts).catch(() => {});
          } else {
            creditGuess(state, player, "correct", pts).catch(() => {});
          }

          // Check if all answers revealed
          const allRevealed = state.currentQuestion.answers.every((_, i) => state.revealedAnswers.has(i));
          if (allRevealed || state.status === "stealing") {
            await endRound(io, state, roomId, player.team);
          } else {
            // Rotate to next player on the playing team for the next answer
            rotatePlayingDesignatedPlayer(state);
            startAnswerTimer(io, state, roomId);
            io.to(roomId).emit("game_state", serializeGameState(state));
          }
        } else {
          if (normSub) state.wrongAnswers.add(normSub);
          if (state.status === "playing") {
            io.to(roomId).emit("answer_wrong", { playerName: player.name, team: player.team, answer });
            creditGuess(state, player, "wrong").catch(() => {});
            state.strikes++;
            io.to(roomId).emit("strike", { strikes: state.strikes });

            if (state.strikes >= 3) {
              // Solo: no steal — end the round immediately
              if (state.isSolo) {
                await endRound(io, state, roomId, 1);
                return;
              }
              // Do NOT rotate before transitioning to steal — lastGuesserTeam must stay
              // pointing at the player who actually made the final (3rd) guess.
              state.status = "stealing";
              state.strikes = 0;
              const stealingTeam = state.playingTeam === 1 ? 2 : 1;
              initStealTurn(state, stealingTeam);
              io.to(roomId).emit("steal_chance", { team: stealingTeam });
              startAnswerTimer(io, state, roomId);
              io.to(roomId).emit("game_state", serializeGameState(state));
            } else {
              rotatePlayingDesignatedPlayer(state);
              startAnswerTimer(io, state, roomId);
              io.to(roomId).emit("game_state", serializeGameState(state));
            }
          } else if (state.status === "stealing") {
            io.to(roomId).emit("answer_wrong", { playerName: player.name, team: player.team, answer });
            creditGuess(state, player, "wrong").catch(() => {});
            // Failed steal — playing team gets points
            await endRound(io, state, roomId, state.playingTeam!);
          }
        }
      } finally {
        answerProcessing.delete(roomId);
      }
    });

    socket.on("send_chat", ({ roomId, message }: { roomId: string; message: string }) => {
      if (!message?.trim()) return;
      const playerName = socket.data.playerName ?? "Anonymous";
      const trimmedMessage = message.trim().slice(0, 200);
      const createdAt = new Date().toISOString();

      // Store in in-memory chat history (cap at 100 messages) — no DB write needed.
      // Chat is ephemeral: it only lasts as long as the room exists in memory.
      const state = gameStates.get(roomId);
      if (state) {
        state.chatHistory.push({ playerName, message: trimmedMessage, createdAt });
        if (state.chatHistory.length > 100) state.chatHistory.shift();
      }

      io.to(roomId).emit("chat_message", { playerName, message: trimmedMessage, createdAt });
      bumpRoomActivity(io, roomId);
    });

    socket.on("next_round", async ({ roomId }: { roomId: string }) => {
      const state = gameStates.get(roomId);
      if (!state || state.status !== "between_rounds") return;

      // Primary lookup by current socket.id; fall back to name-based scan so a
      // recently-reconnected host (whose socket.id was just swapped in join_room)
      // is still recognized if join_room hasn't fully processed yet.
      let player = state.players.get(socket.id);
      if (!player && socket.data.playerName) {
        const nameKey = (socket.data.playerName as string).trim().toLowerCase();
        for (const p of state.players.values()) {
          if (p.name.trim().toLowerCase() === nameKey) { player = p; break; }
        }
      }
      if (!player?.isHost) return;

      // Cancel the auto-advance timer — host is manually advancing
      clearAutoAdvanceTimer(roomId);
      bumpRoomActivity(io, roomId);
      const error = await advanceToNextRound(io, roomId);
      if (error) {
        socket.emit("next_round_error", { message: error });
      }
    });

    socket.on("delete_room", async ({ roomId }: { roomId: string }) => {
      const state = gameStates.get(roomId);
      if (!state) return;
      const player = state.players.get(socket.id);
      if (!player?.isHost) return;

      clearAutoAdvanceTimer(roomId);
      for (const [sid, p] of state.players.entries()) {
        clearPlayerDisconnectTimer(sid);
        const key = p.name.trim().toLowerCase();
        if (activeNicknames.get(key) === sid) activeNicknames.delete(key);
      }
      gameStates.delete(roomId);
      try {
        await db.delete(chatMessagesTable).where(eq(chatMessagesTable.roomId, roomId));
        await db.delete(roomsTable).where(eq(roomsTable.id, roomId));
        broadcastLobbyUpdate();
      } catch {
        // ignore DB errors
      }

      io.to(roomId).emit("room_deleted", { roomId });
    });

    socket.on("leave_room", async ({ roomId }: { roomId: string }) => {
      clearPlayerDisconnectTimer(socket.id);
      await handlePlayerLeave(io, socket, roomId);
      socket.leave(roomId);
      socket.data.roomId = null;
    });

    socket.on("kick_player", async ({ roomId, targetName }: { roomId: string; targetName: string }) => {
      const state = gameStates.get(roomId);
      if (!state) return;
      const requester = state.players.get(socket.id);
      if (!requester?.isHost) return;

      // Find the target player by name
      let targetSocketId: string | null = null;
      for (const [sid, p] of state.players.entries()) {
        if (p.name === targetName) { targetSocketId = sid; break; }
      }
      if (!targetSocketId || targetSocketId === socket.id) return;

      // Cancel any disconnect grace timer for the target
      clearPlayerDisconnectTimer(targetSocketId);

      // Notify the kicked player — they'll navigate away
      io.to(targetSocketId).emit("kicked");

      // Remove them from the room without emitting player_left (we'll emit player_kicked instead)
      const targetSocket = io.sockets.sockets.get(targetSocketId) ?? ({
        id: targetSocketId,
        data: { playerName: targetName, roomId },
        leave: (_: string) => {},
      } as unknown as import("socket.io").Socket);

      await handlePlayerLeave(io, targetSocket, roomId, { suppressPlayerLeft: true });
      targetSocket.leave(roomId);
      targetSocket.data.roomId = null;

      // Emit a single, clearly-worded kick announcement to everyone still in the room
      io.to(roomId).emit("player_kicked", { playerName: targetName, hostName: requester.name });
    });

    socket.on("disconnect", () => {
      const { roomId, playerName } = socket.data;
      if (!roomId) {
        // Never joined a room — clean up nickname immediately
        if (playerName) {
          const key = (playerName as string).trim().toLowerCase();
          if (activeNicknames.get(key) === socket.id) activeNicknames.delete(key);
        }
        return;
      }

      const state = gameStates.get(roomId);
      if (!state || !state.players.has(socket.id)) {
        // Not tracked in state — clean up nickname immediately
        if (playerName) {
          const key = (playerName as string).trim().toLowerCase();
          if (activeNicknames.get(key) === socket.id) activeNicknames.delete(key);
        }
        return;
      }

      // Solo rooms: clean up immediately — no grace window
      if (state.isSolo) {
        clearAnswerTimer(roomId);
        clearFaceoffAnswerTimer(roomId);
        clearAutoAdvanceTimer(roomId);
        if (playerName) {
          const key = (playerName as string).trim().toLowerCase();
          if (activeNicknames.get(key) === socket.id) activeNicknames.delete(key);
        }
        handlePlayerLeave(io, socket, roomId).catch(() => {});
        return;
      }

      // Start a 30-minute grace window — player keeps their slot while reconnecting.
      // Remove from activeNicknames immediately so the same player can re-enter via the lobby;
      // the join_room reconnect logic (which uses gameStates) will restore their slot.
      if (playerName) {
        const key = (playerName as string).trim().toLowerCase();
        if (activeNicknames.get(key) === socket.id) activeNicknames.delete(key);
      }
      const disconnectedAt = Date.now();
      playerDisconnectTimes.set(socket.id, disconnectedAt);
      console.log(`Socket ${socket.id} (${playerName}) disconnected from ${roomId} — grace timer started`);
      const timer = setTimeout(async () => {
        playerDisconnectTimers.delete(socket.id);
        // Record this player as kicked so the client sees the message on next reconnect
        const idleMs = Date.now() - (playerDisconnectTimes.get(socket.id) ?? disconnectedAt);
        playerDisconnectTimes.delete(socket.id);
        const idleMinutes = Math.round(idleMs / 60_000);
        if (playerName) {
          kickedPlayers.set((playerName as string).trim().toLowerCase(), idleMinutes);
        }
        console.log(`Grace timer expired for ${playerName} in ${roomId} (idle ~${idleMinutes}m) — removing player`);
        await handlePlayerLeave(io, socket, roomId);
      }, PLAYER_DISCONNECT_GRACE_MS);
      playerDisconnectTimers.set(socket.id, timer);
    });
  });
}

async function handlePlayerLeave(io: SocketServer, socket: Socket, roomId: string, options?: { suppressPlayerLeft?: boolean }) {
  const playerName = socket.data.playerName;
  if (playerName) {
    // Only remove if this socket still owns the nickname
    const key = playerName.trim().toLowerCase();
    if (activeNicknames.get(key) === socket.id) {
      activeNicknames.delete(key);
    }
  }
  const state = gameStates.get(roomId);
  if (state) {
    const departing = state.players.get(socket.id);
    // Guard: if already removed (e.g. kicked then leave_room fires), do nothing
    if (!departing) return;
    state.players.delete(socket.id);
    // Real departure (explicit leave or 10-min grace expiry) — purge from the
    // permanent participant roster so future credits don't include them.
    state.allParticipants.delete(departing.name.toLowerCase());
    try {
      await db.update(roomsTable)
        .set({ playerCount: state.players.size })
        .where(eq(roomsTable.id, roomId));
      broadcastLobbyUpdate();
    } catch (err) {
      // ignore
    }
    if (state.players.size === 0) {
      clearFaceoffAnswerTimer(roomId);
      clearAnswerTimer(roomId);
      await deleteRoomNow(roomId);
    } else {
      // Shared helper: reassign host if needed, then emit player_left
      const emitLeaveEvents = async () => {
        if (departing?.isHost) {
          const remaining = Array.from(state.players.values());
          const nextHost = remaining[Math.floor(Math.random() * remaining.length)];
          remaining.forEach(p => { p.isHost = p.id === nextHost.id; });
          try {
            await db.update(roomsTable)
              .set({ hostName: nextHost.name })
              .where(eq(roomsTable.id, roomId));
          } catch { /* ignore */ }
          io.to(roomId).emit("host_changed", { hostName: nextHost.name });
        }
        if (!options?.suppressPlayerLeft && playerName) io.to(roomId).emit("player_left", { playerName });
      };

      // Check if a team is now empty
      const team1Count = Array.from(state.players.values()).filter(p => p.team === 1).length;
      const team2Count = Array.from(state.players.values()).filter(p => p.team === 2).length;
      const emptyTeam: 1 | 2 | null = team1Count === 0 ? 1 : team2Count === 0 ? 2 : null;

      if (emptyTeam !== null && (state.status === "faceoff" || state.status === "playing" || state.status === "stealing")) {
        const remainingTeam: 1 | 2 = emptyTeam === 1 ? 2 : 1;
        await emitLeaveEvents();

        if (state.status === "faceoff") {
          clearFaceoffAnswerTimer(roomId);
          // No contest possible — skip faceoff (skipFaceoffRound emits game_state)
          await skipFaceoffRound(io, state, roomId);
          return;
        }

        // playing or stealing — award round to the remaining team immediately
        clearAnswerTimer(roomId);
        await endRound(io, state, roomId, remainingTeam);
        return;
      }

      // Both teams still have players — run normal reassignment logic

      // If departing player was the designated faceoff guesser, reassign immediately
      if (state.status === "faceoff" && departing && state.faceoffDesignatedPlayerId === departing.id) {
        clearFaceoffAnswerTimer(roomId);
        state.faceoffUsedPlayerIds.delete(departing.id);
        let newDesignated = pickDesignatedPlayer(state, departing.team);
        if (!newDesignated) {
          // No one left on same team — flip to other team
          const otherTeam: 1 | 2 = departing.team === 1 ? 2 : 1;
          state.faceoffTurn = otherTeam;
          newDesignated = pickDesignatedPlayer(state, otherTeam);
        }
        state.faceoffDesignatedPlayerId = newDesignated;
        if (newDesignated) startFaceoffAnswerTimer(io, roomId);
      }

      // If departing player was the designated playing/stealing guesser, reassign immediately
      if ((state.status === "playing" || state.status === "stealing") &&
          departing && state.playingDesignatedPlayerId === departing.id) {
        clearAnswerTimer(roomId);
        state.playingUsedPlayerIds.delete(departing.id);
        const activeTeam = state.status === "playing"
          ? (state.playingTeam as 1 | 2)
          : (state.playingTeam === 1 ? 2 : 1) as 1 | 2;
        const teamPlayers = Array.from(state.players.values()).filter(p => p.team === activeTeam);
        if (teamPlayers.length > 0) {
          state.playingDesignatedPlayerId = pickPlayingDesignatedPlayer(state, activeTeam);
          startAnswerTimer(io, state, roomId);
        } else {
          // No one left on the active team — end the round
          const winner = activeTeam === state.playingTeam
            ? (state.playingTeam === 1 ? 2 : 1) as 1 | 2
            : (state.playingTeam as 1 | 2);
          endRound(io, state, roomId, winner).catch(() => {});
        }
      }

      // If host left, pick a new host at random
      if (departing?.isHost) {
        const remaining = Array.from(state.players.values());
        const nextHost = remaining[Math.floor(Math.random() * remaining.length)];
        remaining.forEach(p => { p.isHost = p.id === nextHost.id; });
        try {
          await db.update(roomsTable)
            .set({ hostName: nextHost.name })
            .where(eq(roomsTable.id, roomId));
        } catch { /* ignore */ }
        io.to(roomId).emit("host_changed", { hostName: nextHost.name });
      }

      if (!options?.suppressPlayerLeft && playerName) io.to(roomId).emit("player_left", { playerName });
      io.to(roomId).emit("game_state", serializeGameState(state));
    }
  }
}

async function endRound(io: SocketServer, state: GameState, roomId: string, winningTeam: 1 | 2) {
  if (winningTeam === 1) {
    state.team1Score += state.roundPoints;
  } else {
    state.team2Score += state.roundPoints;
  }

  state.status = "between_rounds";
  state.betweenRoundsStartedAt = Date.now();
  state.faceoffTimerStartedAt = null;
  state.roundTimerStartedAt = null;

  // Full board in server state (reconnects / consistency). Client animates reveals using canonicalAnswers on round_over.
  if (state.currentQuestion) {
    state.revealedAnswers = new Set(state.currentQuestion.answers.map((_, idx) => idx));
  }

  try {
    await db.update(roomsTable).set({
      team1Score: state.team1Score,
      team2Score: state.team2Score,
    }).where(eq(roomsTable.id, roomId));
  } catch (err) {
    // ignore
  }

  const canonicalAnswers = state.currentQuestion
    ? state.currentQuestion.answers.map((a, i) => ({ index: i, text: a.text, points: a.points }))
    : null;

  io.to(roomId).emit("round_over", {
    winningTeam,
    points: state.roundPoints,
    team1Score: state.team1Score,
    team2Score: state.team2Score,
    canonicalAnswers,
  });
  io.to(roomId).emit("game_state", serializeGameState(state));

  // Stats: credit each player with a round W or L. If this was the final round,
  // also credit the game W/L based on aggregate score.
  creditRoundEnd(state, winningTeam).catch(() => {});
  if (state.currentRound >= state.totalRounds) {
    creditGameEnd(state).catch(() => {});
    broadcastLobbyUpdate();
  }

  // Auto-advance to next round if host doesn't click within 15 seconds.
  // Always schedule when there are more rounds — advanceToNextRound guards against advancing
  // into a faceoff when a team is empty, but the timer must exist so the round unblocks
  // as soon as a player rejoins and fills the empty team.
  if (state.currentRound < state.totalRounds) {
    scheduleAutoAdvance(io, roomId);
  }
}

export function getRoomPlayers(roomId: string) {
  const state = gameStates.get(roomId);
  if (!state) return [];
  return Array.from(state.players.values()).map(p => ({
    id: p.id,
    name: p.name,
    team: p.team,
    isHost: p.isHost,
    contributedPoints: p.contributedPoints ?? 0,
  }));
}

export function getPlayerSlot(nickname: string): { roomId: string; team: 1 | 2 } | null {
  const key = nickname.trim().toLowerCase();
  for (const [roomId, state] of gameStates.entries()) {
    for (const p of state.players.values()) {
      if (p.name.trim().toLowerCase() === key) {
        return { roomId, team: p.team };
      }
    }
  }
  return null;
}
