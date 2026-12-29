"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react';
import type { ViewerRanks } from '@/lib/viewer-ranks';
import { emoteUses } from '@/lib/emote-tags';
import type { emoteBoard } from '@/lib/emote-counts';
import { boardLine, closingAwards, screenEcho, spotlightLine, type BoardHistory, type RankCard } from '@/lib/overlay-echo';
import type { Spotlight } from '@/lib/viewer-spotlight';
import { allowOptionalPost, CHAT_INTERVAL_MS, groupGameLines, type ChatPacing } from '@/lib/chat-pacing';
import { useSearchParams } from 'next/navigation';
import tmi from 'tmi.js';
import {
  alignTriviaQuestionCategory,
  matchesTriviaAnswer,
  triviaIntroFor,
  type ElroyTriviaQuestion,
  type TriviaCategory,
  detectElroyTriviaCheat,
} from '@/lib/cannabis-trivia';
import { formatTriviaLeaderboardChatMessage } from '@/lib/trivia-scores';
import {
  formatSubCelebrationDetail,
  subTenureFromEventPayload,
  subTenureFromTmiUserstate,
} from '@/lib/sub-tenure';
import {
  buildPeriodicCommandHelpMessage,
  SONG_REQUEST_INVITE,
  buildCommandsChatReply,
  buildCommandsPageUrl,
  COMMANDS_ALLOWED_WHILE_MUTED,
  parseChatCommand,
} from '@/lib/bot-commands';
import { buildTriviaProgressHint } from '@/lib/trivia-hints';
import { buildSpotifyTrackPrompt } from '@/lib/spotify-prompt';
import type { SpotifyTrackSnapshot } from '@/lib/spotify';
import { getBotInstanceId } from '@/lib/bot-instance';
import { getBuildLabel } from '@/lib/build-version';
import { formatDirectiveInjection } from '@/lib/live-directives';
import { createElroyPromptBuilders } from '@/lib/elroy-prompts';
import { isRankingBot } from '@/lib/ranking-bots';
import { VIDEO_INVITE } from '@/lib/video-requests';
import { songPickReply, type SongPickMenu } from '@/lib/song-pick';
import type { SongRequestAction, SongRequestResult, VoteCount } from '@/lib/song-requests';
import { isYouTubeLink } from '@/lib/youtube-request';
import {
  clampReplyLength,
  formatChatReplyBody,
  MAX_TWITCH_CHAT_CHARS,
} from '@/lib/chat-reply';
import type { UserMemoryEvent } from '@/lib/user-memory';
import { controlAuthHeaders } from '@/lib/control-auth';
import { isOffensiveUsername } from '@/lib/offensive-username';
import { asksFollowTime, mentionsElroy, misnamesElroyAsLRoy } from '@/lib/elroy-mention';
import { getStreamerDisplayName } from '@/lib/streamer-name';

const rankLabels = { chat: 'Chat points', regulars: 'Days in chat', trivia: 'Trivia points' };
const requestLabels = {
  open: 'Requests open · !sr song title by artist',
  full: 'Request queue full',
  waiting: 'Request playback on hold',
  off: 'Song requests off',
};
type SongExtras = { playlistNext?: boolean; repeatPending?: boolean; grace?: boolean; theme?: string; dedication?: string; preview?: string[]; spotifyNext?: string };
type TrackCard = SongExtras & { name: string; artists: string; requestedBy?: string; availability: keyof typeof requestLabels; votes?: VoteCount; protectedTrack?: boolean };

const BOT_SESSION_HEARTBEAT_MS = 8_000;
const CONTROL_SECRET_STORAGE_KEY = 'elroy-control-secret';
const CHAT_BRAIN_TIMEOUT_MS = 45_000;
const STREAMER_DISPLAY_NAME = getStreamerDisplayName();

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs = CHAT_BRAIN_TIMEOUT_MS,
) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

function rememberUser(
  username: string,
  displayName: string | undefined,
  event: UserMemoryEvent,
  authHeaders: Record<string, string> = {},
) {
  void fetch('/api/users/remember', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, displayName, event }),
  }).catch((error) => {
    console.warn('User memory write failed', error);
  });
}

function BongContent({ initialControlSecret = '' }: { initialControlSecret?: string }) {
  const [isActive, setIsActive] = useState(false);
  const [botBlockReason, setBotBlockReason] = useState<string | null>(null);

  const searchParams = useSearchParams();
  const controlSecretRef = useRef('');
  const [controlSecretReady, setControlSecretReady] = useState(false);
  const [resolvedControlSecret, setResolvedControlSecret] = useState('');
  const [diagnostics, setDiagnostics] = useState({
    chat: '...',
    twitch: '...',
    build: getBuildLabel(process.env.NEXT_PUBLIC_BUILD_ID || 'dev'),
    update: 'auto-update checking…',
  });
  const [postUpdateCheck, setPostUpdateCheck] = useState(false);
  const [overlayAuthStatus, setOverlayAuthStatus] = useState<'checking' | 'missing' | 'rejected' | 'ok' | 'open'>('checking');
  const [overlayAuthSource, setOverlayAuthSource] = useState<'path' | 'query' | 'storage' | 'none'>('none');
  // Stream-clean by default once ignited: add ?hud=on to see diagnostics while troubleshooting.
  const showHud = searchParams.get('hud') === 'on';
  const showWidgets = searchParams.get('widgets') !== 'off';
  const [widgetTrivia, setWidgetTrivia] = useState<{
    category: TriviaCategory;
    question: string;
    points: number;
    endsAt: number;
    hint?: string;
    winner?: string;
    answer?: string;
  } | null>(null);
  const [widgetTrack, setWidgetTrack] = useState<TrackCard | null>(null);
  const ballotRef = useRef<{ trackId: string; deviceId: string; startedAt: number } | null>(null);
  const voteChoices = useRef(new Map<string, string>());
  const lastSongStatus = useRef(0);
  const songPicks = useRef(new Map<string, SongPickMenu>());
  const songInfoTimes = useRef(new Map<string, number>());
  const videoStatus = useRef({ open: false, at: 0, invited: 0, announced: '' });
  const pacing = useRef<ChatPacing>({ lastOptional: 0, lastViewer: 0, messages: 0 });
  const gameActiveRef = useRef({ blackjack: true, roulette: true, pick3: true, pick4: true });
  const [spotlight, setSpotlight] = useState<Spotlight | null>(null);
  const [spotlightQueue, setSpotlightQueue] = useState<Spotlight[]>([]);
  useEffect(() => {
    if (spotlight || widgetTrivia || !spotlightQueue.length) return;
    setSpotlight(spotlightQueue[0]);
    setSpotlightQueue(spotlightQueue.slice(1));
  }, [spotlightQueue, spotlight, widgetTrivia]);
  useEffect(() => {
    if (!spotlight || widgetTrivia) return;
    const hide = setTimeout(() => setSpotlight(null), 12_000);
    return () => clearTimeout(hide);
  }, [spotlight, widgetTrivia]);
  const [widgetTables, setWidgetTables] = useState({ blackjack: false, roulette: false, pick3: false, pick4: false });
  const [rankCard, setRankCard] = useState<RankCard | null>(null);
  const boardHistory = useRef<BoardHistory>({});
  const boardLoadingAt = useRef(0);
  const lastRankCredit = useRef(new Map<string, number>());
  const lastCommunityCommand = useRef(0);
  const lastFollowCheck = useRef(0);
  const lastPreferenceReply = useRef(0);
  const lastNominationCard = useRef(0);
  const lastSupportCheck = useRef(0);
  const lastEmoteCommand = useRef(0);
  const lastPreferenceCommand = useRef(new Map<string, number>());
  const [widgetNow, setWidgetNow] = useState(() => Date.now());
  const widgetTrackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notPlayingPollsRef = useRef(0);
  const widgetTriviaTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [runtimeHud, setRuntimeHud] = useState({
    stream: 'checking…',
    irc: 'off',
    chat: 'idle',
    mute: '',
  });

  const clientRef = useRef<tmi.Client | null>(null);
  const botInstanceIdRef = useRef('');
  const botSessionHeartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isActiveRef = useRef(false);

  const recentChatRef = useRef<Array<{ user: string; text: string; at: number }>>([]);

  const silencedUntilRef = useRef(0);

  const muteCountdownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const responseQueueRef = useRef<Promise<void>>(Promise.resolve());

  const elroySpeakerLoginsRef = useRef<Set<string>>(new Set());
  const elroySpeakerUserIdsRef = useRef<Set<string>>(new Set());
  const recentElroyOutboundRef = useRef<Array<{ fingerprint: string; at: number }>>([]);
  const recentElroyRepliesRef = useRef<string[]>([]);
  /** Spotify is playing (refreshed by the now-playing poll; expires if polls stop). */

  const lastMentionReplyByUserRef = useRef<Map<string, number>>(new Map());

  const mentionHistoryByUserRef = useRef<Map<string, number[]>>(new Map());

  const ELROY_SYSTEM_BROADCAST = /^elroy initiated\./i;

  const POWERUP_MUTE_MS = 10 * 60 * 1000;
  const SHUT_ELROY_POWERUP_PATTERN = /shut\s+elroy\s+up(\s+for\s+10\s+minutes?)?/i;

  const CELEBRATION_COOLDOWN_MS = 25_000;
  const FOLLOWER_POLL_MS = 45_000;
  const CHANNEL_EVENTS_POLL_MS = 5_000;
  const STREAM_CHECKIN_MS = 20 * 60 * 1000;
  // No real cooldown for the host — just enough to not answer one sentence twice.

  /** Safety cap even for the host: at most this many mic-triggered replies per minute. */

  const STREAM_POLL_MS = 15_000;
  const TRIVIA_ANSWER_WINDOW_MS = 5 * 60 * 1000;
  const TRIVIA_CHECK_MS = 30_000;
  const BLACKJACK_TICK_MS = 4_000;
  const ROULETTE_TICK_MS = 4_000;
  const PICK_TICK_MS = 4_000;
  const COMMAND_HELP_INTERVAL_MS = 7 * 60 * 1000;

  const SESSION_CHAT_MAX = 600;
  const SESSION_STORAGE_KEY = 'elroy-stream-session';
  const SESSION_RESUME_MAX_GAP_MS = 20 * 60 * 1000;
  const MENTION_USER_COOLDOWN_MS = 6_000;
  /** Spam guard: more than this many mentions from one viewer in a minute → they wait a minute. */
  const MENTION_BURST_LIMIT = 4;
  const MENTION_BURST_WINDOW_MS = 60_000;
  const RECENT_REPLY_MEMORY = 6;
  const startupStoppedRef = useRef(false);
  const POST_UPDATE_DIAGNOSTICS_KEY = 'elroy-post-update-diagnostics';
  const VERSION_POLL_MS = 90_000;
  const DIRECTIVE_POLL_MS = 12_000;
  const SPOTIFY_POLL_MS = 10_000;
  const SPOTIFY_RECONNECT_REMINDER_MS = 4 * 60 * 1000;
  const CANNABIS_FACTS = [
    'The word "canvas" comes from cannabis — sailcloth was historically made from hemp.',
    'Cannabis has been cultivated for thousands of years; ancient China used hemp for rope and medicine.',
    'Hemp seeds are a complete plant protein and were eaten on long sea voyages.',
    'The human body has an endocannabinoid system that interacts with compounds found in cannabis.',
    'George Washington grew hemp at Mount Vernon for industrial fiber, not smoking.',
    'Cannabis contains over 100 different cannabinoids besides THC and CBD.',
    'Industrial hemp was legal tender to pay taxes in early America.',
    'Terpenes in cannabis are the same aromatic compounds found in citrus, pine, and lavender.',
    'Hemp can grow up to 15 feet tall in a single season with relatively little water.',
    'Ancient Indian texts describe cannabis as one of five sacred plants.',
    'Hemp plastic is biodegradable and was used in early Ford car prototypes.',
    'CBD was first isolated from cannabis by chemist Roger Adams in 1940.',
    'Cannabis pollen grains have been found in tombs dating back over 2,500 years.',
    'Hemp fiber is stronger than cotton and was used for ship rigging and uniforms.',
    'The 710 community celebrates oil culture — 710 upside-down spells OIL.',
  ];

  const randomCannabisFact = () =>
    CANNABIS_FACTS[Math.floor(Math.random() * CANNABIS_FACTS.length)];

  const lastCelebrationRef = useRef(0);
  const knownFollowerIdsRef = useRef<Set<string>>(new Set());
  const followersInitializedRef = useRef(false);
  const followerPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const channelEventsPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastChannelEventPollRef = useRef(Date.now() - 120_000);
  const processedChannelEventIdsRef = useRef<Set<string>>(new Set());
  const recentCelebrationKeysRef = useRef<Map<string, number>>(new Map());
  const streamTitleRef = useRef('');
  const streamGameRef = useRef('');
  const streamCheckinRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const streamPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const triviaPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const blackjackPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const roulettePollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pickPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastCommandHelpAtRef = useRef(0);
  const lastInviteAt = useRef(0);
  const requestsOpenAt = useRef(0);
  const requestsEnabledAt = useRef(0);
  const commandHelpIndexRef = useRef(0);
  const commandsPageUrlRef = useRef('');
  const spotifyPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastSpotifyTrackIdRef = useRef<string | null>(null);
  const lastSpotifyReconnectReminderAtRef = useRef(0);
  const streamLiveRef = useRef(false);
  const lastTriviaAtRef = useRef(0);
  const recentTriviaHistoryRef = useRef<Array<{ category: TriviaCategory; question: string; id: string }>>([]);
  const activeTriviaRef = useRef<{
    category: TriviaCategory;
    question: string;
    answers: string[];
    displayAnswer: string;
    points: number;
    askedAt: number;
    answered: boolean;
    lastCountdownMinute: number;
    guesses: string[];
  } | null>(null);
  const triviaAskInFlightRef = useRef(false);
  const sessionChatRef = useRef<Array<{ user: string; text: string; at: number }>>([]);
  const streamStartedAtRef = useRef<number | null>(null);
  const twitchStart = useRef('');
  const shutElroyPowerUpIdRef = useRef<string | null>(null);
  const rewardIdsRef = useRef<{ roast?: string; ask?: string }>({});
  const powerupPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastRedemptionPollRef = useRef(Date.now());
  const processedRedemptionIdsRef = useRef<Set<string>>(new Set());
  const powerupStorageWarnedRef = useRef(false);
  const POWERUP_POLL_MS = 4_000;
  const directivePollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const versionPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const liveDirectivesRef = useRef<{ sticky: string[]; next: string[] }>({ sticky: [], next: [] });
  const processedPushIdsRef = useRef<Set<string>>(new Set());
  const processedControlCommandIdsRef = useRef<Set<string>>(new Set());
  const stopBotRef = useRef<(announceUser?: string) => Promise<void>>(async () => {});
  const pendingDeployReloadRef = useRef(false);
  const bundledBuildIdRef = useRef(process.env.NEXT_PUBLIC_BUILD_ID || 'dev');

  const offensiveBanAttemptedRef = useRef<Set<string>>(new Set());

  const controlSecretFromPath = initialControlSecret.trim();
  const controlSecretFromQuery =
    searchParams.get('controlKey')?.trim()
    || searchParams.get('key')?.trim()
    || searchParams.get('secret')?.trim()
    || '';

  const controlHeaders = useCallback((extra: Record<string, string> = {}): Record<string, string> => {
    return controlAuthHeaders(controlSecretRef.current, extra);
  }, []);

  const verifyOverlaySecret = useCallback(async (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    try {
      const res = await fetch('/api/control/verify', {
        headers: controlAuthHeaders(trimmed),
        cache: 'no-store',
      });
      return res.ok;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      commandsPageUrlRef.current = buildCommandsPageUrl(window.location.origin);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const statusRes = await fetch('/api/control/status', { cache: 'no-store' });
        const statusData = await statusRes.json() as { configured?: boolean };
        const authRequired = statusData.configured === true;

        if (!authRequired) {
          if (!cancelled) {
            setOverlayAuthStatus('open');
            setControlSecretReady(true);
          }
          return;
        }

        let stored = '';
        try {
          stored = sessionStorage.getItem(CONTROL_SECRET_STORAGE_KEY)?.trim() || '';
        } catch {
          stored = '';
        }

        const candidates: Array<{ secret: string; source: 'path' | 'query' | 'storage' }> = [];
        if (controlSecretFromPath) {
          candidates.push({ secret: controlSecretFromPath, source: 'path' });
        }
        if (controlSecretFromQuery && controlSecretFromQuery !== controlSecretFromPath) {
          candidates.push({ secret: controlSecretFromQuery, source: 'query' });
        }
        if (stored && !candidates.some((item) => item.secret === stored)) {
          candidates.push({ secret: stored, source: 'storage' });
        }

        if (!candidates.length) {
          if (!cancelled) {
            setOverlayAuthStatus('missing');
            setControlSecretReady(true);
          }
          return;
        }

        for (const { secret, source } of candidates) {
          const ok = await verifyOverlaySecret(secret);
          if (cancelled) return;
          if (!ok) continue;

          controlSecretRef.current = secret;
          setResolvedControlSecret(secret);
          setOverlayAuthSource(source);
          setOverlayAuthStatus('ok');
          setControlSecretReady(true);
          try {
            sessionStorage.setItem(CONTROL_SECRET_STORAGE_KEY, secret);
          } catch {
            /* ignore */
          }
          return;
        }

        if (!cancelled) {
          try {
            sessionStorage.removeItem(CONTROL_SECRET_STORAGE_KEY);
          } catch {
            /* ignore */
          }
          controlSecretRef.current = '';
          setResolvedControlSecret('');
          setOverlayAuthStatus('rejected');
          setControlSecretReady(true);
        }
      } catch {
        if (!cancelled) {
          setOverlayAuthStatus('rejected');
          setControlSecretReady(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [controlSecretFromPath, controlSecretFromQuery, verifyOverlaySecret]);

  const normalizeChatFingerprint = useCallback((text: string) => (
    text.trim().toLowerCase().replace(/\s+/g, ' ')
  ), []);

  const registerElroySpeaker = useCallback((login?: string, userId?: string) => {
    const normalized = login?.trim().toLowerCase();
    if (normalized) elroySpeakerLoginsRef.current.add(normalized);
    const id = userId?.trim();
    if (id) elroySpeakerUserIdsRef.current.add(id);
  }, []);

  const isElroySystemBroadcast = useCallback((message: string) => (
    ELROY_SYSTEM_BROADCAST.test(message.trim())
    || /^elroy is back/i.test(message.trim())
    || /^shut elroy up/i.test(message.trim())
  ), []);

  const isKnownElroySpeakerLogin = useCallback((normalizedUser: string) => {
    if (elroySpeakerLoginsRef.current.has(normalizedUser)) return true;
    const tokenUsesElroyName = [...elroySpeakerLoginsRef.current].some((login) => login.includes('elroy'));
    return tokenUsesElroyName && normalizedUser.includes('elroy');
  }, []);

  const rememberElroyOutbound = useCallback((text: string, senderLogin?: string) => {
    const fingerprint = normalizeChatFingerprint(text);
    if (!fingerprint) return;
    recentElroyOutboundRef.current.push({ fingerprint, at: Date.now() });
    recentElroyOutboundRef.current = recentElroyOutboundRef.current
      .filter((entry) => Date.now() - entry.at < 180_000)
      .slice(-50);
    registerElroySpeaker(senderLogin);
  }, [normalizeChatFingerprint, registerElroySpeaker]);

  const isEchoOfElroyOutbound = useCallback((message: string) => {
    const fingerprint = normalizeChatFingerprint(message);
    if (!fingerprint) return false;
    return recentElroyOutboundRef.current.some((entry) => (
      entry.fingerprint === fingerprint
      || fingerprint.startsWith(entry.fingerprint.slice(0, 48))
      || entry.fingerprint.startsWith(fingerprint.slice(0, 48))
    ));
  }, [normalizeChatFingerprint]);

  const seedElroySpeakerLogins = useCallback(async () => {
    const logins = new Set<string>();
    const userIds = new Set<string>();
    // The bot's own login comes from its OAuth token (via /api/twitch/chat-status below).

    try {
      const res = await fetch('/api/twitch/chat-status', {
        headers: controlHeaders(),
        cache: 'no-store',
      });
      if (res.ok) {
        const data = await res.json() as {
          tokenLogin?: string;
          speakerLogins?: string[];
          speakerUserIds?: string[];
        };
        const tokenLogin = data.tokenLogin?.trim().toLowerCase();
        if (tokenLogin) logins.add(tokenLogin);
        for (const login of data.speakerLogins ?? []) {
          const normalized = login.trim().toLowerCase();
          if (normalized) logins.add(normalized);
        }
        for (const userId of data.speakerUserIds ?? []) {
          const normalized = userId.trim();
          if (normalized) userIds.add(normalized);
        }
      }
    } catch {
      /* chat-status optional — outbound messages are still checked for echoes */
    }

    elroySpeakerLoginsRef.current = logins;
    elroySpeakerUserIdsRef.current = userIds;
  }, [controlHeaders]);

  const isElroyChatSpeaker = useCallback((
    userstate: tmi.ChatUserstate,
    normalizedUser: string,
    normalizedChannel: string,
    message: string,
  ) => {
    if (isElroySystemBroadcast(message)) return true;
    if (isEchoOfElroyOutbound(message)) return true;
    // The broadcaster is a human. If Elroy ever posts with the broadcaster token, those lines are
    // already caught by the outbound-echo check above, so everything else the host types is real.
    if (normalizedUser === normalizedChannel) return false;
    if (isKnownElroySpeakerLogin(normalizedUser)) return true;
    const userId = userstate['user-id'];
    if (userId && elroySpeakerUserIdsRef.current.has(userId)) return true;
    if (userstate.badges?.bot === '1') return true;
    return false;
  }, [isEchoOfElroyOutbound, isElroySystemBroadcast, isKnownElroySpeakerLogin]);

  const isFullyMuted = () => Date.now() < silencedUntilRef.current;

  const syncMuteHud = useCallback(() => {
    if (!isFullyMuted()) {
      setRuntimeHud((prev) => ({ ...prev, mute: '' }));
      return;
    }
    const minutesLeft = Math.max(1, Math.ceil((silencedUntilRef.current - Date.now()) / 60_000));
    setRuntimeHud((prev) => ({ ...prev, mute: 'Chat muted (~' + minutesLeft + 'm)' }));
  }, []);

  const resolveShutElroyPowerUpId = useCallback(async () => {
    try {
      const res = await fetch('/api/twitch/powerups', {
        headers: controlHeaders(),
      });
      const data = await res.json();
      const id = data.shut_elroy_powerup_id as string | null | undefined;
      if (id) {
        shutElroyPowerUpIdRef.current = id;
        console.info('Shut Elroy power-up auto-detected:', id, data.shut_elroy_title);
      } else if (data.error) {
        console.warn('Shut Elroy power-up lookup:', data.error);
      }
      return Boolean(id);
    } catch (e) {
      console.warn('Shut Elroy power-up lookup failed', e);
      return false;
    }
  }, [controlHeaders]);

  const ensureEventSubSubscription = useCallback(async () => {
    try {
      const res = await fetch('/api/twitch/eventsub/subscribe', {
        method: 'POST',
        headers: controlHeaders(),
      });
      const data = await res.json();
      if (data.ok) {
        console.info('EventSub listeners:', data.lifecycle?.status ?? data.power_up?.status, data.lifecycle?.callback ?? data.power_up?.callback);
      } else {
        console.warn('EventSub listener setup:', data.lifecycle?.message || data.power_up?.message || data.lifecycle?.status || data.power_up?.status);
      }
    } catch (e) {
      console.warn('EventSub subscription failed', e);
    }
  }, []);

  const isShutElroyPowerUpRedemption = (message: string, tags: tmi.ChatUserstate) => {
    const tagRecord = tags as Record<string, string | undefined>;
    const tagId =
      tagRecord['custom-reward-id']
      || tagRecord['power-up-id']
      || tagRecord['msg-param-powerup-id'];
    const cachedId = shutElroyPowerUpIdRef.current;
    if (cachedId && tagId === cachedId) return true;

    if (!SHUT_ELROY_POWERUP_PATTERN.test(message)) return false;

    const lower = message.toLowerCase();
    return Boolean(
      tagId ||
      tagRecord['msg-id'] === 'highlighted-message' ||
      /\b(redeemed|used|activated)\b/.test(lower) ||
      /\bpower[\s-]?up\b/.test(lower),
    );
  };

  const sayChat = useCallback(async (message: string): Promise<boolean> => {
    const text = message.trim();
    if (!text) return false;
    rememberElroyOutbound(text);

    try {
      const res = await fetch('/api/twitch/say', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ message: text }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        const detail = data.error || `HTTP ${res.status}`;
        const hudLine = res.status === 401
          ? 'chat blocked — overlay not authorized'
          : `chat failed — ${detail}`;
        setRuntimeHud((prev) => ({ ...prev, chat: hudLine }));
        throw new Error(detail);
      }
      const data = await res.json().catch(() => ({})) as { sender_login?: string };
      rememberElroyOutbound(text, data.sender_login);
      setRuntimeHud((prev) => ({ ...prev, chat: 'sent' }));
      return true;
    } catch (error) {
      console.warn('Twitch say failed', error);
      return false;
    }
  }, [controlHeaders, rememberElroyOutbound]);

  const optionalPost = useCallback((minimumMessages = 3) => {
    if (isFullyMuted() || !streamLiveRef.current) return false;
    const round = activeTriviaRef.current;
    const playing = Boolean(round && !round.answered) || Object.values(gameActiveRef.current).some(Boolean);
    const last = recentElroyOutboundRef.current.at(-1)?.at ?? 0;
    return allowOptionalPost(pacing.current, Date.now(), last, playing, minimumMessages);
  }, []);

  useEffect(() => {
    if (!isActive) return;
    let stopped = false;
    const timer = setInterval(async () => {
      if (stopped || !streamLiveRef.current || isFullyMuted()) return;
      const status = await fetch('/api/videos?chat', { headers: controlHeaders(), cache:'no-store', signal: AbortSignal.timeout(5000) })
        .then(r => r.ok ? r.json() : null).catch(() => null);
      if (stopped || !status || !streamLiveRef.current || isFullyMuted()) return;
      const state = videoStatus.current;
      state.open = status.open;
      state.at = Date.now();
      if (status.run && state.announced !== status.run && optionalPost(1)) {
        state.announced = status.run;
        void sayChat('🎬 Watching @' + status.user + '’s pick! Rate it with !fire or !trash. Three !vskip votes end the video.');
      }
    }, 6000);
    return () => { stopped = true; clearInterval(timer); };
  }, [isActive, controlHeaders, optionalPost, sayChat]);

  const recognition = useCallback(async (body: Record<string, unknown>) => {
    const res = await fetch('/api/recognition', {
      method: 'POST', headers: controlHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body),
    });
    if (res.status !== 200) return null;
    return res.json() as Promise<{ song?: Spotlight; winner?: Spotlight; mvp?: Spotlight; mvpLead?: string; card?: Spotlight; awards?: Spotlight[]; detail?: string; unlocked?: boolean }>;
  }, [controlHeaders]);

  const readRanks = useCallback(async (): Promise<ViewerRanks> => {
    const res = await fetch('/api/viewer-ranks', { headers: controlHeaders(), cache: 'no-store' });
    if (!res.ok) throw new Error('Rankings unavailable');
    return res.json();
  }, [controlHeaders]);

  const readEmotes = useCallback(async (): Promise<Awaited<ReturnType<typeof emoteBoard>>> => {
    const res = await fetch('/api/emotes', { headers: controlHeaders(), cache: 'no-store' });
    if (!res.ok) throw new Error('Emotes unavailable');
    return res.json();
  }, [controlHeaders]);

  useEffect(() => {
    if (!isActive || !showWidgets || searchParams.get('ranks') === 'off') return;
    let stopped = false;
    let rotation = 0;
    let hide: ReturnType<typeof setTimeout>;
    const show = async () => {
      boardLoadingAt.current = Date.now();
      try {
        const ranks = await readRanks();
        if (stopped) return;
        const categories = (Object.keys(rankLabels) as (keyof ViewerRanks)[]).filter(key => ranks[key].length);
        const index = rotation++ % (categories.length + (streamLiveRef.current ? 2 : 1));
        const category = categories[index];
        if (category) setRankCard({ title: rankLabels[category], rows: ranks[category] });
        else if (index === categories.length) {
          const emotes = await readEmotes();
          if (stopped || !emotes.total) return;
          setRankCard({ title: emotes.label, rows: [], emotes });
        }
        else if (streamLiveRef.current) {
          const goal = await recognition({ action: 'goal' });
          if (stopped || !goal?.detail) return;
          setRankCard({ title: 'Crew goal', rows: [], goal: goal.detail, mvpLead: goal.mvpLead });
        } else return;
        hide = setTimeout(() => setRankCard(null), 12_000);
      } catch { /* Retry on the next rotation. */ }
      finally { if (!stopped) boardLoadingAt.current = 0; }
    };
    void show();
    const timer = setInterval(show, 60_000);
    return () => { stopped = true; boardLoadingAt.current = 0; clearInterval(timer); clearTimeout(hide); setRankCard(null); };
  }, [isActive, showWidgets, searchParams, readRanks, readEmotes, recognition]);

  const celebrateViewer = (card: Spotlight, automatic = false) => {
    if (isFullyMuted()) return;
    // Queue only the visual. The visible card gets a chance to echo once shown.
    if (automatic) {
      if (!showWidgets || searchParams.get('ranks') === 'off') {
        if (!card.quiet && optionalPost(1)) void sayChat(spotlightLine(card));
        return;
      }
      setSpotlightQueue(previous => {
        if (previous.some(item => item.username === card.username && item.detail === card.detail)) return previous;
        if (card.celebration) return [card, ...previous].slice(0, 16);
        return previous.length >= 4 ? previous : [...previous, card];
      });
    } else {
      // A moderator explicitly requested this spotlight. Answer once, immediately.
      setSpotlight({ ...card, quiet: true });
      if (!card.quiet) void sayChat(spotlightLine(card));
    }
  };

  const preferenceCommand = async (action: string, username: string, userId: string, arg: string) => {
    const now = Date.now();
    const key = userId + ':' + action;
    if (now - (lastPreferenceCommand.current.get(key) ?? 0) < 8_000 && !/\boff$/i.test(arg)) return;
    lastPreferenceCommand.current.set(key, now);
    try {
      const result = await recognition({ action, username, userId, arg });
      if (!result || isFullyMuted()) return;
      if (result.card && streamLiveRef.current && (result.card.celebration || Date.now() - lastNominationCard.current >= 60_000)) {
        if (!result.card.celebration) lastNominationCard.current = Date.now();
        celebrateViewer({ ...result.card, quiet: !!result.card.celebration }, true);
      }
      // Process changes even during a burst, but don't produce a burst of confirmations.
      if (!result.detail || Date.now() - lastPreferenceReply.current < 15_000) return;
      lastPreferenceReply.current = Date.now();
      const greeting = result.card?.celebration === 'birthday' ? 'Happy birthday! ' : '';
      void sayChat('@' + username + ' ' + greeting + result.detail);
    } catch { /* Don't fill chat with storage errors. */ }
  };

  const communityCommand = async (command: 'ranks' | 'bounty' | 'stats' | 'spotlight' | 'records' | 'goal' | 'hall' | 'weekly' | 'rival', arg: string, extra = '') => {
    if (Date.now() - lastCommunityCommand.current < 5000) return;
    lastCommunityCommand.current = Date.now();
    try {
      if (command === 'records' || command === 'goal' || command === 'hall' || command === 'weekly' || command === 'rival') {
        const book = await recognition({ action: command, username: arg, titles: extra.toLowerCase() === 'titles', arg: extra });
        if (!book?.detail) throw new Error();
        return void sayChat('@' + arg + ' • ' + book.detail);
      }
      if (command === 'stats' || command === 'spotlight') {
        const login = arg.toLowerCase().replace(/^@/, '');
        if (!/^[a-z0-9_]{1,25}$/.test(login) || isRankingBot(login) || isOffensiveUsername(login)) {
          return void sayChat('Try !elroyspotlight @viewer with a Twitch username.');
        }
        const res = await fetch('/api/viewer-ranks?username=' + login, { headers: controlHeaders(), cache: 'no-store' });
        if (!res.ok) throw new Error();
        const card: Spotlight = await res.json();
        if (isFullyMuted()) return;
        if (command === 'stats' && !card.tenure) {
          return void sayChat(['@' + login, 'No verified follow date available', card.detail].filter(Boolean).join(' • '));
        }
        if (!card.detail) return void sayChat('No confirmed stats for @' + login + ' yet. Chat or play !trivia to earn points.');
        if (command === 'spotlight') return celebrateViewer(card);
        return void sayChat('@' + login + ' • ' + card.detail);
      }
      if (command === 'bounty') {
        if (!streamLiveRef.current) return void sayChat('The crew bounty opens when the channel goes live. Type !elroybounty then to start it.');
        const res = await fetch('/api/bounty', { method: 'POST', headers: controlHeaders() });
        if (!res.ok) throw new Error();
        return void sayChat((await res.json()).message);
      }
      const key = arg.toLowerCase() || 'chat';
      if (key !== 'chat' && key !== 'regulars' && key !== 'trivia') return void sayChat('Try !elroyranks chat, !elroyranks regulars, or !elroyranks trivia.');
      const rows = (await readRanks())[key];
      void sayChat(boardLine({ title: rankLabels[key], rows }) || 'No scores yet.');
    } catch { void sayChat('Could not load that board right now. Try again in a minute.'); lastCommunityCommand.current = Date.now() + 55_000; }
  };

  const postTwitchAnnounce = useCallback(async (
    message: string,
    color: 'primary' | 'blue' | 'green' | 'orange' | 'purple' = 'primary',
  ) => {
    const text = message.trim();
    if (!text) return false;
    rememberElroyOutbound(text);
    try {
      const res = await fetch('/api/twitch/announce', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ message: text, color }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({})) as { sender_login?: string };
        rememberElroyOutbound(text, data.sender_login);
        setRuntimeHud((prev) => ({ ...prev, chat: 'announced' }));
        return true;
      }
    } catch (error) {
      console.warn('Twitch announce failed', error);
    }
    return sayChat(text);
  }, [controlHeaders, rememberElroyOutbound, sayChat]);

  const shouldSkipDuplicateCelebration = useCallback((key: string, windowMs = 30_000) => {
    const last = recentCelebrationKeysRef.current.get(key) ?? 0;
    if (Date.now() - last < windowMs) return true;
    recentCelebrationKeysRef.current.set(key, Date.now());
    return false;
  }, []);

  const streamMetadataLine = useCallback(() => {
    const title = streamTitleRef.current.trim();
    const game = streamGameRef.current.trim();
    if (title && game) return `Stream title: "${title}". Playing: ${game}.`;
    if (title) return `Stream title: "${title}".`;
    if (game) return `Currently playing: ${game}.`;
    return '';
  }, []);

  const stopMuteCountdown = useCallback(() => {
    if (muteCountdownRef.current) {
      clearInterval(muteCountdownRef.current);
      muteCountdownRef.current = null;
    }
  }, []);

  const postMuteCountdown = useCallback(() => {
    const msLeft = silencedUntilRef.current - Date.now();
    if (msLeft <= 0) {
      silencedUntilRef.current = 0;
      stopMuteCountdown();
      syncMuteHud();
      void sayChat('Elroy is back — you can talk to me again.');
      return;
    }
    syncMuteHud();
    const minutesLeft = Math.ceil(msLeft / 60_000);
    void sayChat(
      `${minutesLeft} minute${minutesLeft === 1 ? '' : 's'} until Elroy can talk again.`,
    );
  }, [sayChat, stopMuteCountdown, syncMuteHud]);

  const enterFullMute = useCallback((redeemer?: string) => {
    stopMuteCountdown();
    silencedUntilRef.current = Date.now() + POWERUP_MUTE_MS;
    syncMuteHud();

    const opener = redeemer
      ? `@${redeemer} shut Elroy up — chat paused for 10 minutes.`
      : 'Shut Elroy Up power-up activated — chat paused for 10 minutes.';
    void sayChat(opener);
    postMuteCountdown();
    muteCountdownRef.current = setInterval(() => {
      postMuteCountdown();
    }, 60_000);
  }, [postMuteCountdown, stopMuteCountdown, sayChat, syncMuteHud]);

  const pollPowerupRedemptions = useCallback(async () => {
    const cachedId = shutElroyPowerUpIdRef.current;
    if (!cachedId) return;

    try {
      const res = await fetch(`/api/twitch/powerup-redemptions?since=${lastRedemptionPollRef.current}&_=${Date.now()}`, {
        headers: controlHeaders(),
      });
      const data = await res.json();
      if (data.storage === 'memory' && !powerupStorageWarnedRef.current) {
        powerupStorageWarnedRef.current = true;
        console.warn('Power-up redemptions using in-memory storage — add Vercel KV / Upstash Redis or redemptions may be missed.', data.warning);
      }
      const redemptions = (data.redemptions ?? []) as Array<{
        id: string;
        userLogin: string;
        rewardId: string;
      }>;

      for (const redemption of redemptions) {
        if (processedRedemptionIdsRef.current.has(redemption.id)) continue;
        if (redemption.rewardId && redemption.rewardId !== cachedId) continue;
        processedRedemptionIdsRef.current.add(redemption.id);
        enterFullMute(redemption.userLogin);
      }

      if (typeof data.serverTime === 'number') {
        lastRedemptionPollRef.current = data.serverTime;
      }
    } catch (e) {
      console.warn('Power-up redemption poll failed', e);
    }
  }, [controlHeaders, enterFullMute]);

  const startPowerupRedemptionPolling = useCallback(() => {
    if (powerupPollRef.current) return;
    lastRedemptionPollRef.current = Date.now() - 120_000;
    void pollPowerupRedemptions();
    powerupPollRef.current = setInterval(() => {
      void pollPowerupRedemptions();
    }, POWERUP_POLL_MS);
  }, [pollPowerupRedemptions]);

  const stopPowerupRedemptionPolling = useCallback(() => {
    if (powerupPollRef.current) {
      clearInterval(powerupPollRef.current);
      powerupPollRef.current = null;
    }
  }, []);

  const persistStreamSession = useCallback(() => {
    if (typeof window === 'undefined' || !streamStartedAtRef.current) return;
    try {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
        startedAt: streamStartedAtRef.current,
        twitchStart: twitchStart.current,
        trivia: activeTriviaRef.current?.answered ? null : activeTriviaRef.current,
        lastInviteAt: lastInviteAt.current,
        lastHelpAt: lastCommandHelpAtRef.current,
        pacing: pacing.current,
        boardHistory: boardHistory.current,
        songPicks: [...songPicks.current].filter(([, menu]) => menu.expires > Date.now()),
        savedAt: Date.now(),
        messages: sessionChatRef.current,
      }));
    } catch (e) {
      console.warn('Session save failed', e);
    }
  }, []);

  const clearStreamSession = useCallback(() => {
    songPicks.current.clear();
    sessionChatRef.current = [];
    streamStartedAtRef.current = null;
    twitchStart.current = '';
    activeTriviaRef.current = null;
    setWidgetTrivia(null);
    recentTriviaHistoryRef.current = [];
    if (typeof window !== 'undefined') {
      try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* ignore */ }
    }
  }, []);

  const restoreStreamSession = useCallback(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        startedAt?: number;
        twitchStart?: string;
        trivia?: typeof activeTriviaRef.current;
        lastInviteAt?: number;
        lastHelpAt?: number;
        pacing?: ChatPacing;
        boardHistory?: BoardHistory;
        songPicks?: [string, SongPickMenu][];
        savedAt?: number;
        messages?: Array<{ user: string; text: string; at: number }>;
      };
      // Only resume a session that was still being written recently (deploy reload / OBS restart).
      // Anything older is a previous stream that ended without Elroy seeing it go offline.
      const lastActivity = parsed.savedAt
        ?? parsed.messages?.[0]?.at
        ?? parsed.startedAt
        ?? 0;
      if (Date.now() - lastActivity > SESSION_RESUME_MAX_GAP_MS) {
        localStorage.removeItem(SESSION_STORAGE_KEY);
        return;
      }
      if (parsed.startedAt && Array.isArray(parsed.messages)) {
        streamStartedAtRef.current = parsed.startedAt;
        twitchStart.current = parsed.twitchStart ?? '';
        const active = parsed.trivia;
        if (active && !active.answered && Date.now() < active.askedAt + TRIVIA_ANSWER_WINDOW_MS) {
          activeTriviaRef.current = active;
          setWidgetTrivia({ category: active.category, question: active.question, points: active.points, endsAt: active.askedAt + TRIVIA_ANSWER_WINDOW_MS });
        }
        lastInviteAt.current = parsed.lastInviteAt ?? 0;
        lastCommandHelpAtRef.current = parsed.lastHelpAt ?? Date.now();
        if (parsed.pacing) pacing.current = parsed.pacing;
        boardHistory.current = parsed.boardHistory ?? {};
        songPicks.current = new Map((parsed.songPicks ?? []).filter(([, menu]) => menu.expires > Date.now()));
        sessionChatRef.current = parsed.messages.slice(0, SESSION_CHAT_MAX);
      }
    } catch (e) {
      console.warn('Session restore failed', e);
    }
  }, []);

  useEffect(() => {
    if (!isActive || !showWidgets || searchParams.get('ranks') === 'off' || widgetTrivia || (!spotlight && !rankCard)) return;
    // Match the visible widget's priority. Never queue chat for a card that has gone away.
    const tryEcho = () => {
      if (!isActiveRef.current || !streamLiveRef.current || !streamStartedAtRef.current) return false;
      const now = Date.now();
      const echo = screenEcho(spotlight, rankCard, boardHistory.current, now);
      if (!echo || isEchoOfElroyOutbound(echo.line)) return false;
      if (!optionalPost(1)) return false;
      if (echo.key) boardHistory.current[echo.key] = { at: now, line: echo.line };
      persistStreamSession();
      void sayChat(echo.line);
      return true;
    };
    if (tryEcho()) return;
    // The four-minute gap may expire a few seconds into this 12-second card.
    const remaining = pacing.current.lastOptional + CHAT_INTERVAL_MS - Date.now();
    if (remaining > 0 && remaining < 12_000) {
      const timeout = setTimeout(tryEcho, remaining + 10);
      return () => clearTimeout(timeout);
    }
  }, [isActive, showWidgets, searchParams, spotlight, rankCard, widgetTrivia, optionalPost, isEchoOfElroyOutbound, persistStreamSession, sayChat]);

  const canSafelyReloadForDeploy = useCallback(() => {
    // Never swap code under a live show — a bad deploy mid-stream takes Elroy down on air.
    // The update lands once the stream ends (or refresh the OBS browser source to take it now).
    if (streamLiveRef.current) return false;
    const trivia = activeTriviaRef.current;
    if (trivia && !trivia.answered) return false;
    return true;
  }, []);

  const tryApplyDeployUpdate = useCallback(async () => {
    if (!pendingDeployReloadRef.current) return;

    if (isActiveRef.current && !canSafelyReloadForDeploy()) {
      setDiagnostics((prev) => ({
        ...prev,
        update: streamLiveRef.current
          ? 'update ready — applies after stream (refresh OBS source to take it now)'
          : 'update pending — waiting for safe moment',
      }));
      return;
    }

    pendingDeployReloadRef.current = false;
    persistStreamSession();

    if (typeof window !== 'undefined') {
      sessionStorage.setItem(POST_UPDATE_DIAGNOSTICS_KEY, '1');
    }

    if (isActiveRef.current) {
      try {
        await sayChat('🔄 Elroy updating — back in a few seconds.');
        await new Promise<void>((resolve) => setTimeout(resolve, 2000));
      } catch {
        /* ignore */
      }
    }

    window.location.reload();
  }, [canSafelyReloadForDeploy, persistStreamSession, sayChat]);

  const pollDeployVersion = useCallback(async () => {
    try {
      const res = await fetch(`/api/version?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) {
        setDiagnostics((prev) => ({ ...prev, update: 'auto-update check failed' }));
        return;
      }
      const data = await res.json() as { buildId?: string; label?: string };
      const remoteBuildId = typeof data.buildId === 'string' ? data.buildId : '';
      const localLabel = getBuildLabel(bundledBuildIdRef.current);
      const remoteLabel = typeof data.label === 'string' ? data.label : getBuildLabel(remoteBuildId);

      if (!remoteBuildId || remoteBuildId === bundledBuildIdRef.current) {
        pendingDeployReloadRef.current = false;
        setDiagnostics((prev) => ({
          ...prev,
          build: localLabel,
          update: 'live · auto-update on',
        }));
        return;
      }

      console.info('Elroy deploy detected:', bundledBuildIdRef.current, '->', remoteBuildId);
      setDiagnostics((prev) => ({
        ...prev,
        build: localLabel,
        update: `update ${remoteLabel} available`,
      }));
      pendingDeployReloadRef.current = true;
      await tryApplyDeployUpdate();
    } catch (error) {
      console.warn('Deploy version poll failed', error);
      setDiagnostics((prev) => ({ ...prev, update: 'auto-update check failed' }));
    }
  }, [tryApplyDeployUpdate]);

  const startVersionPolling = useCallback(() => {
    if (versionPollRef.current) return;
    void pollDeployVersion();
    versionPollRef.current = setInterval(() => {
      void pollDeployVersion();
    }, VERSION_POLL_MS);
  }, [pollDeployVersion]);

  const stopVersionPolling = useCallback(() => {
    if (versionPollRef.current) {
      clearInterval(versionPollRef.current);
      versionPollRef.current = null;
    }
  }, []);

  const rememberChatLine = useCallback((user: string, text: string) => {
    const normalized = text.trim();
    if (!normalized) return;
    const now = Date.now();
    recentChatRef.current = [
      { user, text: normalized, at: now },
      ...recentChatRef.current.filter((entry) => now - entry.at < STREAM_CHECKIN_MS),
    ].slice(0, 80);
    if (streamLiveRef.current) {
      sessionChatRef.current = [
        { user, text: normalized, at: now },
        ...sessionChatRef.current,
      ].slice(0, SESSION_CHAT_MAX);
      persistStreamSession();
    }
  }, [persistStreamSession]);

  const fetchStreamStatus = useCallback(async () => {
    let startedAt = '';
    let streamStatus: 'live' | 'offline' | 'unknown' = 'unknown';
    let viewerCount: number | null = null;
    let title = streamTitleRef.current;
    let gameName = streamGameRef.current;
    try {
      const res = await fetch(`/api/twitch/stream?t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json();
      if (typeof data.started_at === 'string') startedAt = data.started_at;
      if (res.ok && (data.status === 'live' || data.status === 'offline' || data.status === 'unknown')) {
        streamStatus = data.status;
        if (typeof data.viewer_count === 'number') viewerCount = data.viewer_count;
        if (typeof data.title === 'string') title = data.title;
        if (typeof data.game_name === 'string') gameName = data.game_name;
      } else if (res.ok && data.is_live) {
        streamStatus = 'live';
        if (typeof data.viewer_count === 'number') viewerCount = data.viewer_count;
        if (typeof data.title === 'string') title = data.title;
        if (typeof data.game_name === 'string') gameName = data.game_name;
      } else if (res.ok) {
        streamStatus = 'offline';
      }
    } catch (e) {
      console.warn('Stream status fetch failed', e);
    }
    streamTitleRef.current = title;
    streamGameRef.current = gameName;
    const isLive = streamStatus === 'live';
    return { isLive, streamStatus, viewerCount, title, gameName, startedAt };
  }, []);

  const sampleSessionChat = useCallback((maxLines = 120) => {
    const messages = sessionChatRef.current;
    if (messages.length <= maxLines) return messages;
    const step = Math.ceil(messages.length / maxLines);
    return messages.filter((_, index) => index % step === 0).slice(0, maxLines);
  }, []);

  const runDiagnostics = useCallback(async (opts?: { afterDeploy?: boolean }) => {
    const afterDeploy = opts?.afterDeploy === true;
    setDiagnostics((prev) => ({
      ...prev,
      chat: '...',
      twitch: '...',
      update: afterDeploy ? 'checking systems after update…' : prev.update,
    }));

    try {
      const chat = await fetch('/api/chat', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ prompt: 'ping' }),
      });
      const twitchStatus = await fetch('/api/twitch/chat-status', {
        headers: controlHeaders(),
      });
      const twitchData = await twitchStatus.json() as {
        ok?: boolean;
        error?: string;
        hint?: string;
        tokenLogin?: string;
      };
      const twitchLabel = twitchStatus.ok && twitchData.ok
        ? `✅ ${twitchData.tokenLogin || 'ready'}`
        : '❌';
      if (!twitchStatus.ok || !twitchData.ok) {
        const twitchHud = twitchData.error
          ? `${twitchData.error}${twitchData.hint ? ` — ${twitchData.hint}` : ''}`
          : 'Twitch chat not configured on server';
        setRuntimeHud((prev) => ({ ...prev, chat: twitchHud }));
      }

      setDiagnostics((prev) => ({
        ...prev,
        chat: chat.status === 200 ? '✅' : '❌',
        twitch: twitchLabel,
        update: afterDeploy ? 'updated · systems checked' : prev.update,
      }));
    } catch (e) {
      console.error(e);
      if (afterDeploy) {
        setDiagnostics((prev) => ({
          ...prev,
          chat: '❌',
          twitch: '❌',
          update: 'update check failed',
        }));
      }
    }
  }, [controlHeaders]);

  useEffect(() => {
    if (!controlSecretReady || overlayAuthStatus !== 'ok' && overlayAuthStatus !== 'open') return;
    void runDiagnostics();
  }, [controlSecretReady, overlayAuthStatus, resolvedControlSecret, runDiagnostics]);
  useEffect(() => {
    if (!widgetTrivia || widgetTrivia.winner) return;
    const timer = setInterval(() => setWidgetNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [widgetTrivia]);
  useEffect(() => {
    startVersionPolling();
    return () => stopVersionPolling();
  }, [startVersionPolling, stopVersionPolling]);

  // Prompt text lives in lib/elroy-prompts.ts (pure + testable); this wires it to live state.
  const promptBuilders = useMemo(() => createElroyPromptBuilders({
    streamer: STREAMER_DISPLAY_NAME,
    checkinWindowMs: STREAM_CHECKIN_MS,
    recentChat: () => recentChatRef.current,
    streamMetadataLine: () => streamMetadataLine(),
    sampleSessionChat: (maxLines) => sampleSessionChat(maxLines),
    streamStartedAt: () => streamStartedAtRef.current,
  }), [sampleSessionChat, streamMetadataLine]);
  const {
    buildSongRequestIntroPrompt,
    buildRoastRedeemPrompt,
    buildAskRedeemPrompt,
    buildChatAwarePrompt,
    buildMentionPrompt,
    buildLRoyRoastPrompt,
    buildTriviaCheatRoastPrompt,
    buildSubPrompt,
    buildRaidPrompt,
    buildBitsPrompt,
    buildStreamCheckinPrompt,
    buildStreamGreetingPrompt,
    buildStreamGoodbyePrompt,
    buildStreamSummaryPrompt,
  } = promptBuilders;

  const processBongLogic = useCallback(async (
    input: string,
    user?: string,
    viewer?: string,
    viewerId?: string,
    casual = false,
  ) => {
    try {
      if (isFullyMuted()) return;

      const sticky = liveDirectivesRef.current.sticky;
      const next = liveDirectivesRef.current.next;
      const directiveBlock = formatDirectiveInjection(sticky, next);
      const hadNextDirectives = next.length > 0;

      const personalizationRule = user
        ? `- Address ${user} by their preferred name if supplied, otherwise use their username.`
        : `- Keep it general for the whole chat, not aimed at one person.`;
      const lengthRule = `- Write 2-4 sentences for Twitch chat.
- Hard cap ${MAX_TWITCH_CHAT_CHARS} characters. Keep it to one paragraph.`;
      const recentReplies = recentElroyRepliesRef.current;
      const antiRepeatBlock = recentReplies.length
        ? `\n\nYour last few lines in chat (do NOT reuse their openers, jokes, catchphrases, or structure):\n${recentReplies.map((line) => `- ${line}`).join('\n')}`
        : '';
      const fullPrompt = `${input}${directiveBlock}${antiRepeatBlock}\n\nResponse requirements:\n${lengthRule}\n- Keep the same OG personality and rhythm.\n${personalizationRule}`;
      let res: Response;
      try {
        res = await fetchWithTimeout('/api/chat', {
          method: 'POST',
          headers: controlHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ prompt: fullPrompt, viewer, viewerId, casual }),
        });
      } catch (error) {
        const timedOut = error instanceof DOMException && error.name === 'AbortError';
        console.warn('Chat brain request failed', error);
        setRuntimeHud((prev) => ({
          ...prev,
          chat: timedOut ? 'brain timed out — try again' : 'brain unreachable',
        }));
        if (user) {
          const failLine = clampReplyLength(
            timedOut ? 'Brain timed out — try again in a sec.' : 'Brain unreachable — check overlay auth.',
            MAX_TWITCH_CHAT_CHARS - (`@${user} `.length),
          );
          await sayChat(`@${user} ${failLine}`);
        }
        return;
      }
      const data = await res.json() as { text?: string; error?: string };
      if (!res.ok || !data.text?.trim()) {
        console.warn('Chat brain failed', data.error || res.status);
        setRuntimeHud((prev) => ({
          ...prev,
          chat: res.status === 401 ? 'brain blocked — overlay not authorized' : `brain error ${res.status}`,
        }));
        if (user) {
          const failLine = clampReplyLength(
            data.error || 'Brain stall — check Gemini billing in AI Studio.',
            MAX_TWITCH_CHAT_CHARS - (`@${user} `.length),
          );
          await sayChat(`@${user} ${failLine}`);
        }
        return;
      }
      if (hadNextDirectives) {
        liveDirectivesRef.current = { ...liveDirectivesRef.current, next: [] };
        void fetch('/api/directives', {
          method: 'POST',
          headers: controlHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'consume-next' }),
        }).catch((error) => {
          console.warn('Directive consume failed', error);
        });
      }
      const safeChatText = formatChatReplyBody(data.text, user);
      recentElroyRepliesRef.current = [
        ...recentElroyRepliesRef.current,
        safeChatText.slice(0, 160),
      ].slice(-RECENT_REPLY_MEMORY);
      await sayChat(user ? `@${user} ${safeChatText}` : safeChatText);

    } catch (e) { console.error(e); }
  }, [controlHeaders, sayChat]);

  const queueBongLogic = useCallback((input: string, user?: string, viewer?: string, viewerId?: string, casual = false) => {
    responseQueueRef.current = responseQueueRef.current
      .then(() => processBongLogic(input, user, viewer, viewerId, casual))
      .catch((e) => { console.error(e); });
    return responseQueueRef.current;
  }, [processBongLogic]);

  const pollLiveDirectives = useCallback(async () => {
    try {
      const res = await fetch(`/api/directives?t=${Date.now()}`, {
        cache: 'no-store',
        headers: controlHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json() as {
        sticky?: Array<{ id: string; text: string }>;
        next?: Array<{ id: string; text: string }>;
        push?: Array<{ id: string; text: string }>;
      };

      liveDirectivesRef.current = {
        sticky: (data.sticky ?? []).map((item) => item.text),
        next: (data.next ?? []).map((item) => item.text),
      };

      for (const item of data.push ?? []) {
        if (processedPushIdsRef.current.has(item.id)) continue;
        processedPushIdsRef.current.add(item.id);

        void queueBongLogic('Respond to this broadcaster prompt in Twitch chat:\n' + item.text);

        void fetch('/api/directives', {
          method: 'POST',
          headers: controlHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'ack-push', id: item.id }),
        }).catch((error) => {
          console.warn('Push ack failed', error);
        });
      }
    } catch (error) {
      console.warn('Directive poll failed', error);
    }
  }, [controlHeaders, queueBongLogic]);

  const pollBotControls = useCallback(async () => {
    try {
      const res = await fetch(`/api/bot/controls?t=${Date.now()}`, {
        cache: 'no-store',
        headers: controlHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json() as {
        commands?: Array<{ id: string; type: string }>;
      };

      const ackIds: string[] = [];
      for (const command of data.commands ?? []) {
        if (!command?.id || processedControlCommandIdsRef.current.has(command.id)) continue;
        processedControlCommandIdsRef.current.add(command.id);
        ackIds.push(command.id);
        if (command.type === 'disconnect') {
          void stopBotRef.current();
        }
      }

      if (ackIds.length) {
        void fetch('/api/bot/controls', {
          method: 'POST',
          headers: controlHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'ack', commandIds: ackIds }),
        }).catch((error) => {
          console.warn('Bot controls ack failed', error);
        });
      }
    } catch (error) {
      console.warn('Bot controls poll failed', error);
    }
  }, [controlHeaders]);

  useEffect(() => {
    void pollLiveDirectives();
    void pollBotControls();
    directivePollRef.current = setInterval(() => {
      void pollLiveDirectives();
      void pollBotControls();
    }, DIRECTIVE_POLL_MS);
    return () => {
      if (directivePollRef.current) {
        clearInterval(directivePollRef.current);
        directivePollRef.current = null;
      }
    };
  }, [pollBotControls, pollLiveDirectives]);

  const canCelebrate = (kind: 'sub' | 'bits' | 'raid') => {
    const cooldown = kind === 'raid'
      ? 15_000
      : CELEBRATION_COOLDOWN_MS;
    return Date.now() - lastCelebrationRef.current >= cooldown;
  };

  const moderateOffensiveChatter = useCallback((
    username: string,
    displayName?: string,
    userId?: string,
  ) => {
    const login = username.trim();
    const display = displayName?.trim();
    const offensive = isOffensiveUsername(login) || Boolean(display && isOffensiveUsername(display));
    if (!offensive) return false;

    const key = login.toLowerCase();
    if (!offensiveBanAttemptedRef.current.has(key)) {
      offensiveBanAttemptedRef.current.add(key);
      void fetch('/api/twitch/ban', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          login: key,
          userId: userId?.trim() || undefined,
          reason: 'Auto-ban: offensive username',
        }),
      }).then(async (res) => {
        if (!res.ok) {
          const data = await res.json().catch(() => ({})) as { error?: string };
          console.warn('Auto-ban failed', key, data.error || res.status);
        } else {
          console.info('Auto-banned', key);
        }
      }).catch((error) => {
        console.warn('Auto-ban request failed', error);
      });
    }
    return true;
  }, [controlHeaders]);

  const recordFollow = useCallback((
    username: string,
    memoryEvent?: Record<string, unknown>,
  ) => {
    if (!username.trim()) return;
    if (moderateOffensiveChatter(
      username,
      username,
      typeof memoryEvent?.user_id === 'string' ? memoryEvent.user_id : undefined,
    )) return;
    rememberUser(username, username, {
      type: 'follow',
      followedAt: typeof memoryEvent?.followed_at === 'string' ? memoryEvent.followed_at : undefined,
    }, controlHeaders());
  }, [controlHeaders, moderateOffensiveChatter]);

  const celebrate = useCallback((
    kind: 'sub' | 'bits' | 'raid',
    username: string,
    extra = '',
    bitsAmount?: number,
    memoryEvent?: Record<string, unknown>,
  ) => {
    if (!username.trim()) return;
    const dedupeKey = kind === 'bits'
      ? `bits:${username.toLowerCase()}:${bitsAmount ?? 0}`
      : `${kind}:${username.toLowerCase()}`;
    // Same event arriving from both IRC and EventSub — handle it once.
    if (shouldSkipDuplicateCelebration(dedupeKey, kind === 'raid' ? 60_000 : 30_000)) return;

    // Always remember supporters, even offline or mid-burst, so !aboutme stays accurate.
    if (kind === 'sub') {
      const payload = memoryEvent ?? {};
      const tenure = subTenureFromEventPayload(payload as Record<string, unknown>);
      rememberUser(username, username, {
        type: 'sub',
        tier: typeof payload.tier === 'string' ? payload.tier : undefined,
        months: tenure.cumulativeMonths ?? undefined,
        streakMonths: tenure.streakMonths ?? undefined,
        isGift: payload.is_gift === true,
      }, controlHeaders());
    }
    if (kind === 'bits') rememberUser(username, username, { type: 'bits', amount: bitsAmount }, controlHeaders());

    if (!streamLiveRef.current || isFullyMuted()) return;

    if (!canCelebrate(kind)) {
      // Gift recipients arrive as a flood of sub events during a gift bomb — the gifter gets thanked.
      if (memoryEvent?.is_gift === true) return;
      // Burst (sub train, bits spam): skip the AI line, but never leave a supporter unthanked.
      const quickLine = kind === 'bits'
        ? `💎 @${username} thank you for the bits!`
        : kind === 'raid'
          ? `🚨 @${username} thank you for the raid!`
          : `💜 @${username} thank you for the sub!`;
      void sayChat(quickLine);
      return;
    }

    lastCelebrationRef.current = Date.now();
    const prompt =
      kind === 'sub' ? buildSubPrompt(username, extra)
      : kind === 'raid' ? buildRaidPrompt(username, Number(extra) || 0)
      : buildBitsPrompt(username, extra);
    void queueBongLogic(prompt, username);
  }, [buildBitsPrompt, buildRaidPrompt, buildSubPrompt, controlHeaders, queueBongLogic, sayChat, shouldSkipDuplicateCelebration]);

  const handleRaid = useCallback(async (login: string, viewers: number) => {
    if (!login.trim()) return;
    if (shouldSkipDuplicateCelebration(`raid:${login.toLowerCase()}`, 60_000)) return;
    void recognition({ action: 'raid', username: login }).catch(() => {});
    try {
      await fetch('/api/twitch/shoutout', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ login }),
      });
    } catch (error) {
      console.warn('Raid shoutout failed', error);
    }
    celebrate('raid', login, String(viewers));
  }, [celebrate, controlHeaders, recognition, shouldSkipDuplicateCelebration]);

  const pollNewFollowers = useCallback(async () => {
    try {
      const res = await fetch('/api/twitch/followers', {
        headers: controlHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.followers)) return;

      if (!followersInitializedRef.current) {
        for (const follower of data.followers) {
          knownFollowerIdsRef.current.add(follower.user_id);
        }
        followersInitializedRef.current = true;
        return;
      }

      for (const follower of data.followers) {
        if (knownFollowerIdsRef.current.has(follower.user_id)) continue;
        knownFollowerIdsRef.current.add(follower.user_id);
        recordFollow(follower.user_login, { followed_at: follower.followed_at });
      }
    } catch (e) {
      console.warn('Follower poll failed', e);
    }
  }, [controlHeaders, recordFollow]);

  const startFollowerPolling = useCallback(() => {
    if (followerPollRef.current) return;
    void pollNewFollowers();
    followerPollRef.current = setInterval(() => {
      void pollNewFollowers();
    }, FOLLOWER_POLL_MS);
  }, [pollNewFollowers]);

  const stopFollowerPolling = useCallback(() => {
    if (followerPollRef.current) {
      clearInterval(followerPollRef.current);
      followerPollRef.current = null;
    }
    followersInitializedRef.current = false;
    knownFollowerIdsRef.current.clear();
  }, []);

  const pollChannelEvents = useCallback(async () => {
    try {
      const res = await fetch(`/api/twitch/events?since=${lastChannelEventPollRef.current}`, {
        headers: controlHeaders(),
        cache: 'no-store',
      });
      const data = await res.json() as {
        events?: Array<{ id: string; type: string; payload: Record<string, unknown> }>;
        serverTime?: number;
      };
      if (!res.ok || !Array.isArray(data.events)) return;

      for (const event of data.events) {
        if (processedChannelEventIdsRef.current.has(event.id)) continue;
        processedChannelEventIdsRef.current.add(event.id);
        const payload = event.payload ?? {};

        if (event.type === 'raid') {
          const login = String(payload.login ?? '');
          const viewers = Number(payload.viewers ?? 0);
          void handleRaid(login, viewers);
        } else if (event.type === 'follow') {
          const login = String(payload.user_login ?? '');
          const userId = String(payload.user_id ?? '');
          if (userId) knownFollowerIdsRef.current.add(userId);
          recordFollow(login, payload);
        } else if (event.type === 'subscribe') {
          const login = String(payload.user_login ?? '');
          const tenure = subTenureFromEventPayload(payload);
          const detail = formatSubCelebrationDetail({
            cumulativeMonths: tenure.cumulativeMonths ?? 1,
            streakMonths: tenure.streakMonths,
            tier: String(payload.tier ?? '1000'),
            isGift: payload.is_gift === true,
            kind: (tenure.cumulativeMonths ?? 1) <= 1 ? 'new' : 'resub',
          });
          celebrate('sub', login, detail, undefined, payload);
        } else if (event.type === 'subscription_gift') {
          const login = String(payload.user_login ?? '');
          const total = Number(payload.total ?? 1);
          celebrate('sub', login, formatSubCelebrationDetail({
            kind: 'mystery_gift',
            giftCount: total,
            tier: String(payload.tier ?? '1000'),
          }), undefined, payload);
        } else if (event.type === 'subscription_message') {
          const login = String(payload.user_login ?? '');
          const tenure = subTenureFromEventPayload(payload);
          const text = String(payload.text ?? '').trim();
          const detail = formatSubCelebrationDetail({
            cumulativeMonths: tenure.cumulativeMonths,
            streakMonths: tenure.streakMonths,
            tier: String(payload.tier ?? '1000'),
            message: text,
            kind: 'resub',
          });
          celebrate('sub', login, detail, undefined, payload);
        } else if (event.type === 'cheer') {
          const login = String(payload.user_login ?? '');
          const bits = Number(payload.bits ?? 0);
          const message = String(payload.message ?? '').trim();
          const detail = message
            ? `${bits} bits: "${message}"`
            : `${bits} bits`;
          celebrate('bits', login, detail, bits);
        } else if (event.type === 'channel_update') {
          const nextTitle = String(payload.title ?? '');
          const nextGame = String(payload.game_name ?? '');
          const titleChanged = nextTitle && nextTitle !== streamTitleRef.current;
          const gameChanged = nextGame && nextGame !== streamGameRef.current;
          streamTitleRef.current = nextTitle || streamTitleRef.current;
          streamGameRef.current = nextGame || streamGameRef.current;
          if ((titleChanged || gameChanged) && streamLiveRef.current) {
            void postTwitchAnnounce(
              titleChanged && gameChanged
                ? `📺 Now streaming: "${nextTitle}" — playing ${nextGame}`
                : titleChanged
                  ? `📺 New title: "${nextTitle}"`
                  : `🎮 Now playing: ${nextGame}`,
              'blue',
            );
          }
        } else if (event.type === 'poll_end') {
          const title = String(payload.title ?? 'Poll');
          const winner = String(payload.winner ?? 'Nobody');
          void postTwitchAnnounce(`📊 Poll "${title}" ended — winner: ${winner}`, 'purple');
        }
      }

      if (typeof data.serverTime === 'number') {
        lastChannelEventPollRef.current = data.serverTime;
      } else {
        lastChannelEventPollRef.current = Date.now();
      }
    } catch (error) {
      console.warn('Channel events poll failed', error);
    }
  }, [celebrate, controlHeaders, handleRaid, postTwitchAnnounce, recordFollow]);

  const startChannelEventPolling = useCallback(() => {
    if (channelEventsPollRef.current) return;
    lastChannelEventPollRef.current = Date.now() - 120_000;
    void pollChannelEvents();
    channelEventsPollRef.current = setInterval(() => {
      void pollChannelEvents();
    }, CHANNEL_EVENTS_POLL_MS);
  }, [pollChannelEvents]);

  const stopChannelEventPolling = useCallback(() => {
    if (channelEventsPollRef.current) {
      clearInterval(channelEventsPollRef.current);
      channelEventsPollRef.current = null;
    }
    processedChannelEventIdsRef.current.clear();
  }, []);

  const onStreamStarted = useCallback((viewerCount: number | null) => {
    const resumed = Boolean(streamStartedAtRef.current);
    if (!resumed) {
      streamStartedAtRef.current = Date.now();
      sessionChatRef.current = [];
      lastCommandHelpAtRef.current = Date.now();
      commandHelpIndexRef.current = 0;
      lastInviteAt.current = 0;
      pacing.current = { lastOptional: 0, lastViewer: 0, messages: 0 };
      boardHistory.current = {};
      activeTriviaRef.current = null;
      recentTriviaHistoryRef.current = [];
      void queueBongLogic(buildStreamGreetingPrompt(viewerCount, randomCannabisFact()));
    }
    persistStreamSession();
  }, [buildStreamGreetingPrompt, persistStreamSession, queueBongLogic]);

  const onStreamEnded = useCallback((winner?: Spotlight, song?: Spotlight, mvp?: Spotlight) => {
    const summaryPrompt = buildStreamSummaryPrompt();
    const awards = [winner, mvp, song].filter((card): card is Spotlight => !!card).map(card => ({ ...card, quiet: true }));
    setSpotlight(awards[0] ?? null);
    setSpotlightQueue(awards.slice(1));
    setWidgetTrack(null);
    ballotRef.current = null;
    setWidgetTrivia(null);
    activeTriviaRef.current = null;
    responseQueueRef.current = responseQueueRef.current
      .then(async () => {
        const results = closingAwards(awards);
        if (results) await sayChat(results);
        else await processBongLogic(buildStreamGoodbyePrompt());
      })
      .then(() => processBongLogic(summaryPrompt))
      .then(() => { clearStreamSession(); })
      .catch((e) => { console.error(e); });
  }, [buildStreamGoodbyePrompt, buildStreamSummaryPrompt, clearStreamSession, processBongLogic, sayChat]);

  const pollStreamLive = useCallback(async () => {
    const wasLive = streamLiveRef.current;
    const { isLive, streamStatus, startedAt, viewerCount, title, gameName } = await fetchStreamStatus();
    if (streamStatus === 'unknown') return;
    if (isLive && startedAt) {
      if (twitchStart.current && twitchStart.current !== startedAt) clearStreamSession();
      twitchStart.current = startedAt;
    }
    const awards = isLive || wasLive || streamStartedAtRef.current
      ? await recognition({ action: 'stream', live: isLive, startedAt: twitchStart.current, announce: !isFullyMuted() }).catch(() => null)
      : null;
    if (awards?.awards?.length && !isFullyMuted()) {
      const highlights = awards.awards.slice(0, 3).map(card => ({ ...card, title: 'All-time leader · ' + card.title }));
      setSpotlightQueue(prev => [...prev, ...highlights]);
      if (!showWidgets || searchParams.get('ranks') === 'off') {
        const winners = awards.awards.slice(0, 3).map(card => card.title + ' @' + card.username);
        if (optionalPost()) void sayChat('🏆 All-time leaders! ' + winners.join(' · ') + '. Check your titles with !elroyrecords titles.');
      }
    }
    streamLiveRef.current = isLive;
    const metaBits = [
      isLive && viewerCount != null ? `LIVE (~${viewerCount})` : isLive ? 'LIVE' : 'offline',
      title ? `"${title}"` : '',
      gameName || '',
    ].filter(Boolean);
    setRuntimeHud((prev) => ({
      ...prev,
      stream: metaBits.join(' · '),
    }));

    if (!wasLive && isLive) {
      onStreamStarted(viewerCount);
    } else if (wasLive && !isLive) {
      onStreamEnded(awards?.winner, awards?.song, awards?.mvp);
    } else if (!isLive && streamStartedAtRef.current) {
      clearStreamSession();
    } else if (isLive) {
      // Keep the session's savedAt fresh during quiet stretches so a reload mid-stream still resumes.
      persistStreamSession();
    }
  }, [fetchStreamStatus, onStreamEnded, onStreamStarted, persistStreamSession, recognition, clearStreamSession, sayChat, optionalPost, showWidgets, searchParams]);

  const expireTriviaIfNeeded = useCallback(() => {
    const active = activeTriviaRef.current;
    if (!active || active.answered) return;
    if (Date.now() - active.askedAt < TRIVIA_ANSWER_WINDOW_MS) return;

    activeTriviaRef.current = null;
    setWidgetTrivia(null);
    persistStreamSession();
    void postTwitchAnnounce(
      `⏰ Trivia time's up! Nobody got it — the answer was ${active.displayAnswer}.`,
      'purple',
    );
  }, [postTwitchAnnounce, persistStreamSession]);

  const announceTriviaCountdown = useCallback(() => {
    const active = activeTriviaRef.current;
    if (!active || active.answered) return;

    const elapsedMs = Date.now() - active.askedAt;
    if (elapsedMs >= TRIVIA_ANSWER_WINDOW_MS) return;

    const minuteBucket = Math.floor(elapsedMs / 60_000);
    if (minuteBucket <= 0 || minuteBucket >= TRIVIA_ANSWER_WINDOW_MS / 60_000) return;
    if (active.lastCountdownMinute >= minuteBucket) return;

    active.lastCountdownMinute = minuteBucket;
    const remainingMs = TRIVIA_ANSWER_WINDOW_MS - elapsedMs;
    const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
    const countdownPrefix = `⏳ ${remainingMinutes} minute${remainingMinutes === 1 ? '' : 's'} left! Type !answer your guess. `;
    const hint = buildTriviaProgressHint(
      active.answers,
      minuteBucket,
      {
        displayAnswer: active.displayAnswer,
        maxLength: 500 - countdownPrefix.length,
      },
    );
    setWidgetTrivia(prev => prev ? { ...prev, hint } : null);
    persistStreamSession();
    void postTwitchAnnounce(countdownPrefix + hint, 'primary');
  }, [postTwitchAnnounce, persistStreamSession]);

  const askCannabisTrivia = useCallback(async (options?: {
    category?: TriviaCategory;
    requestedBy?: string;
  }) => {
    if (isFullyMuted() || !streamLiveRef.current) return;
    if (activeTriviaRef.current && !activeTriviaRef.current.answered) return;
    if (triviaAskInFlightRef.current) return;

    triviaAskInFlightRef.current = true;
    lastTriviaAtRef.current = Date.now();

    try {
      const roll = Math.random();
      const category: TriviaCategory = options?.category
        ?? (roll < 0.4 ? 'music90s' : roll < 0.8 ? 'cannabis' : 'freaky');
      let picked: ElroyTriviaQuestion | null = null;

      const categoryHistory = recentTriviaHistoryRef.current.filter((entry) => entry.category === category);

      try {
        const generateRes = await fetch('/api/trivia/generate', {
          method: 'POST',
          headers: controlHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            category,
            recentQuestions: categoryHistory.map((entry) => entry.question),
            recentIds: categoryHistory.map((entry) => entry.id),
          }),
        });
        if (generateRes.ok) {
          const data = await generateRes.json();
          if (data.question?.question && Array.isArray(data.question.answers)) {
            picked = alignTriviaQuestionCategory(data.question as ElroyTriviaQuestion);
          }
        } else {
          console.warn('Trivia generation unavailable', generateRes.status);
        }
      } catch (error) {
        console.warn('Trivia pick failed', error);
      }

      if (!picked) {
        void sayChat(
          options?.requestedBy
            ? `@${options.requestedBy} trivia deck is tapped out — every question was asked recently. Try again in a bit.`
            : '🌿 Trivia round skipped — every curated question in the deck was asked recently.',
        );
        return;
      }

      if (activeTriviaRef.current && !activeTriviaRef.current.answered) return;

      const bonus = (await recognition({ action: 'goal' }).catch(() => null))?.unlocked === true;
      if (!streamLiveRef.current || isFullyMuted()) return;
      const roundPoints = Math.max(1, Number(picked.points) || 1) * (bonus ? 2 : 1);
      recentTriviaHistoryRef.current = [
        ...recentTriviaHistoryRef.current,
        { category: picked.category, question: picked.question, id: picked.id },
      ].slice(-40);
      activeTriviaRef.current = {
        category: picked.category,
        question: picked.question,
        answers: picked.answers,
        displayAnswer: picked.displayAnswer,
        points: roundPoints,
        askedAt: Date.now(),
        answered: false,
        lastCountdownMinute: 0,
        guesses: [],
      };
      persistStreamSession();

      if (widgetTriviaTimerRef.current) clearTimeout(widgetTriviaTimerRef.current);
      setWidgetTrivia({
        category: picked.category,
        question: picked.question,
        points: roundPoints,
        endsAt: Date.now() + TRIVIA_ANSWER_WINDOW_MS,
      });
      const requestNote = options?.requestedBy ? ` (requested by @${options.requestedBy})` : '';
      void postTwitchAnnounce(
        `${bonus ? '🔥 Double points! ' : ''}${triviaIntroFor(picked.category)} Type !answer followed by your guess. ${picked.question} — first correct answer gets ${roundPoints} point${roundPoints === 1 ? '' : 's'}!${requestNote}`,
        'orange',
      );
    } finally {
      triviaAskInFlightRef.current = false;
    }
  }, [controlHeaders, persistStreamSession, postTwitchAnnounce, recognition]);

  const runTriviaCycle = useCallback(() => {
    if (!streamLiveRef.current || isFullyMuted()) return;
    announceTriviaCountdown();
    expireTriviaIfNeeded();
  }, [announceTriviaCountdown, expireTriviaIfNeeded]);

  const parseTriviaCategoryRequest = useCallback((raw: string): TriviaCategory | undefined => {
    const token = raw.replace(/^!trivia\b/i, '').trim().toLowerCase();
    if (!token) return undefined;
    if (token === 'cannabis' || token === 'weed' || token === '420') return 'cannabis';
    if (token === 'freaky') return 'freaky';
    if (token === 'music' || token === 'music90s' || token === '90s') return 'music90s';
    return undefined;
  }, []);

  const handleTriviaRequest = useCallback((username: string, rawMessage: string) => {
    if (isFullyMuted()) return;
    if (!streamLiveRef.current) {
      void sayChat(`@${username} trivia only runs while we're live — type !trivia when we're on air.`);
      return;
    }
    if (activeTriviaRef.current && !activeTriviaRef.current.answered) {
      void sayChat(`@${username} trivia's live! Type !answer followed by your guess.`);
      return;
    }
    const category = parseTriviaCategoryRequest(rawMessage);
    const token = rawMessage.replace(/^!trivia\b/i, '').trim().toLowerCase();
    if (token && !category) {
      void sayChat(`@${username} use !trivia or !trivia cannabis / freaky / music90s`);
      return;
    }
    void askCannabisTrivia({ category, requestedBy: username });
  }, [askCannabisTrivia, parseTriviaCategoryRequest, sayChat]);

  const announceStreamMetadata = useCallback(async (username?: string) => {
    try {
      const res = await fetch('/api/twitch/channel', { headers: controlHeaders() });
      const data = await res.json() as { title?: string; game_name?: string };
      if (!res.ok) throw new Error('metadata unavailable');
      streamTitleRef.current = data.title ?? streamTitleRef.current;
      streamGameRef.current = data.game_name ?? streamGameRef.current;
      const title = data.title?.trim() || 'Untitled stream';
      const game = data.game_name?.trim() || 'something mysterious';
      const line = username
        ? `@${username} we're on "${title}" playing ${game}.`
        : `Currently on "${title}" playing ${game}.`;
      await postTwitchAnnounce(line, 'blue');
    } catch (error) {
      console.warn('Stream metadata announce failed', error);
      const fallback = streamMetadataLine();
      if (fallback) {
        await sayChat(username ? `@${username} ${fallback}` : fallback);
      } else if (username) {
        await sayChat(`@${username} stream metadata unavailable right now.`);
      }
    }
  }, [controlHeaders, postTwitchAnnounce, sayChat, streamMetadataLine]);

  const handleClipCommand = useCallback(async (username: string) => {
    try {
      const res = await fetch('/api/twitch/clip', {
        method: 'POST',
        headers: controlHeaders(),
      });
      const data = await res.json() as { url?: string; error?: string };
      if (!res.ok || !data.url) throw new Error(data.error || 'Clip failed');
      await postTwitchAnnounce(`🎬 Clip that! ${data.url}`, 'green');
    } catch (error) {
      console.warn('Clip command failed', error);
      await sayChat(`@${username} clip failed — make sure we're live and Elroy has clips:edit.`);
    }
  }, [controlHeaders, postTwitchAnnounce, sayChat]);

  const handlePollCommand = useCallback(async (username: string, raw: string, isMod: boolean) => {
    if (!isMod) {
      await sayChat(`@${username} mods only — !poll Question? | Option A | Option B`);
      return;
    }
    const body = raw.replace(/^!poll\s+/i, '').trim();
    const parts = body.split('|').map((part) => part.trim()).filter(Boolean);
    if (parts.length < 3) {
      await sayChat(`@${username} use !poll Question? | Option A | Option B [| Option C]`);
      return;
    }
    const [title, ...choices] = parts;
    try {
      const res = await fetch('/api/twitch/poll', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ title, choices, duration: 90 }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Poll failed');
      await postTwitchAnnounce(`📊 Poll live: ${title}`, 'purple');
    } catch (error) {
      console.warn('Poll command failed', error);
      await sayChat(`@${username} poll failed — need channel:manage:polls on the bot token.`);
    }
  }, [controlHeaders, postTwitchAnnounce, sayChat]);

  const commentOnSpotifyTrack = useCallback((
    track: SpotifyTrackSnapshot,
    requestedBy?: string,
  ) => {
    if (!streamLiveRef.current || isFullyMuted()) return;

    lastSpotifyTrackIdRef.current = track.id;
    if (!requestedBy && !optionalPost()) return;
    void queueBongLogic(buildSpotifyTrackPrompt(track), requestedBy);
  }, [queueBongLogic, optionalPost]);

  const maybeRemindSpotifyReconnect = useCallback((reason?: string) => {
    if (!streamLiveRef.current || isFullyMuted()) return;
    if (reason !== 'auth_expired' && reason !== 'not_connected') return;
    const now = Date.now();
    if (now - lastSpotifyReconnectReminderAtRef.current < SPOTIFY_RECONNECT_REMINDER_MS) return;
    lastSpotifyReconnectReminderAtRef.current = now;
    const reconnectUrl = commandsPageUrlRef.current
      ? commandsPageUrlRef.current.replace(/\/commands(?:\?.*)?$/, '/control')
      : '/control';
    const cause = reason === 'auth_expired' ? 'link expired' : 'is not linked';
    void sayChat(
      `${STREAMER_DISPLAY_NAME}, Spotify ${cause} - reconnect it in ${reconnectUrl} so Elroy can announce songs.`,
    );
  }, [sayChat]);

  const pollSpotifyNowPlaying = useCallback(async () => {
    if (isFullyMuted() || !streamLiveRef.current) return;

    try {
      const res = await fetch(`/api/spotify/now-playing?t=${Date.now()}`, {
        cache: 'no-store',
        headers: controlHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json() as SongExtras & {
        connected?: boolean;
        playing?: boolean;
        track?: SpotifyTrackSnapshot | null;
        reason?: string;
        requestMessages?: string[];
        requestsOn?: boolean;
        requestedBy?: string | null;
        availability?: keyof typeof requestLabels;
        votes?: VoteCount;
        protectedTrack?: boolean;
        deviceId?: string;
        startedAt?: number;
        requestIntro?: { name: string; artists: string; releaseYear?: string; requestedByDisplay: string } | null;
      };
      const now = Date.now();
      if (!streamLiveRef.current) return;
      const ballot = streamLiveRef.current && data.requestedBy && data.votes && data.deviceId && data.startedAt && data.track
        ? { trackId: data.track.id, deviceId: data.deviceId, startedAt: data.startedAt } : null;
      const previous = ballotRef.current;
      if (!ballot || previous?.trackId !== ballot.trackId || previous.deviceId !== ballot.deviceId ||
          Math.abs(previous.startedAt - ballot.startedAt) >= 10_000) voteChoices.current.clear();
      ballotRef.current = ballot;
      const open = data.connected && data.playing && data.track && data.availability === 'open';
      const reopened = now - requestsOpenAt.current > 30_000;
      requestsOpenAt.current = open ? now : 0;
      requestsEnabledAt.current = data.requestsOn ? now : 0;
      if (open && streamLiveRef.current && !isFullyMuted() && !data.requestIntro &&
          now - (streamStartedAtRef.current ?? now) >= 30_000 &&
          (!lastInviteAt.current || (reopened && now - lastInviteAt.current >= COMMAND_HELP_INTERVAL_MS)) && optionalPost()) {
        lastInviteAt.current = now;
        lastCommandHelpAtRef.current = now;
        void sayChat(SONG_REQUEST_INVITE);
      }
      if (data.connected && data.reason === 'api_error') {
        setWidgetTrack(null);
        return;
      }
      if (data.connected && data.playing && data.track) {
        // Now-playing card stays up for the whole song.
        notPlayingPollsRef.current = 0;
        const card = {
          name: data.track.name,
          artists: data.track.artists.join(', '),
          requestedBy: data.requestedBy ?? undefined,
          availability: data.availability ?? 'waiting',
          votes: ballot ? data.votes : undefined,
          protectedTrack: data.protectedTrack,
          playlistNext: data.playlistNext, repeatPending: data.repeatPending,
          preview: data.preview, spotifyNext: data.spotifyNext, theme: data.theme,
          grace: data.grace, dedication: data.dedication,
        };
        setWidgetTrack(card);
      } else if (data.connected) {
        // Spotify really says nothing's playing. Three in a row (~30s) = music stopped/paused:
        // hide the card.
        notPlayingPollsRef.current += 1;
        if (notPlayingPollsRef.current >= 3) {
          setWidgetTrack(null);
        }
      }
      for (const line of data.requestMessages ?? []) {
        if (line.trim()) void sayChat(line);
      }
      if (data.requestIntro && optionalPost()) {
        // Introduce the request in chat shortly before the song starts.
        void queueBongLogic(buildSongRequestIntroPrompt(data.requestIntro));
      }
      if (!data.connected) {
        setWidgetTrack(null);
        maybeRemindSpotifyReconnect(data.reason);
        return;
      }
      if (!data.playing || !data.track) return;
      lastSpotifyReconnectReminderAtRef.current = 0;
      if (data.track.id === lastSpotifyTrackIdRef.current) return;
      if (data.requestedBy) {
        // A request Elroy already introduced — skip the second AI comment (the card shows the requester).
        lastSpotifyTrackIdRef.current = data.track.id;
      } else {
        commentOnSpotifyTrack(data.track);
      }
    } catch (error) {
      console.warn('Spotify poll failed', error);
    }
  }, [buildSongRequestIntroPrompt, commentOnSpotifyTrack, controlHeaders, maybeRemindSpotifyReconnect, queueBongLogic, sayChat, optionalPost]);

  const requestSpotifyComment = useCallback(async (username: string) => {
    if (!streamLiveRef.current || isFullyMuted()) return;

    try {
      const res = await fetch(`/api/spotify/now-playing?t=${Date.now()}`, {
        cache: 'no-store',
        headers: controlHeaders(),
      });
      const data = await res.json() as {
        connected?: boolean;
        playing?: boolean;
        track?: SpotifyTrackSnapshot | null;
        reason?: string;
        error?: string;
      };

      if (!data.connected && data.reason !== 'auth_expired') {
        void sayChat(`@${username} Spotify ain't linked — broadcaster connects it from /control.`);
        return;
      }
      if (!data.connected && data.reason === 'auth_expired') {
        void sayChat(`@${username} Spotify link expired - broadcaster reconnects it from /control.`);
        return;
      }
      if (!data.track || !data.playing) {
        void sayChat(`@${username} Nothing playing on Spotify right now.`);
        return;
      }

      commentOnSpotifyTrack(data.track, username);
    } catch {
      void sayChat(`@${username} Couldn't read Spotify — try again in a sec.`);
    }
  }, [commentOnSpotifyTrack, controlHeaders, sayChat]);

  const awardTriviaWinner = useCallback(async (username: string) => {
    const active = activeTriviaRef.current;
    if (!active || active.answered) return;

    active.answered = true;
    persistStreamSession();
    lastTriviaAtRef.current = Date.now();

    let totalWins = 1;
    let bounty = '';
    const awardedPoints = Math.max(1, active.points || 1);
    try {
      const winRes = await fetch('/api/trivia/win', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ username, category: active.category, points: awardedPoints, round: String(active.askedAt), guesses: active.guesses }),
      });
      if (winRes.ok) {
        const data = await winRes.json();
        if (typeof data.score === 'number' && data.score > 0) totalWins = data.score;
        if (data.bounty) bounty = ' • ' + data.bounty;
      }
    } catch (error) {
      console.warn('Trivia score update failed', error);
    }

    if (activeTriviaRef.current === active) {
      setWidgetTrivia((prev) => (prev ? { ...prev, winner: username, answer: active.displayAnswer } : prev));
      if (widgetTriviaTimerRef.current) clearTimeout(widgetTriviaTimerRef.current);
      widgetTriviaTimerRef.current = setTimeout(() => setWidgetTrivia(null), 10_000);
    }
    void sayChat(
      `🎉 @${username} got it FIRST! Correct — ${active.displayAnswer}. (+${awardedPoints} point${awardedPoints === 1 ? '' : 's'} • ${totalWins} total)${bounty}`,
    );
    rememberUser(username, username, {
      type: 'trivia_win',
      category: active.category,
      totalWins,
    }, controlHeaders());
  }, [controlHeaders, sayChat, persistStreamSession]);

  const tryHandleTriviaAnswer = useCallback((username: string, message: string, explicit = false) => {
    if (isFullyMuted()) return false;
    if (!explicit && mentionsElroy(message)) return false;
    const active = activeTriviaRef.current;
    if (!active || active.answered) return false;
    if (Date.now() - active.askedAt > TRIVIA_ANSWER_WINDOW_MS) return false;
    const correct = matchesTriviaAnswer(message, active.answers);
    if (explicit && message && !active.guesses.includes(username)) {
      active.guesses.push(username);
      persistStreamSession();
      void recognition({ action: 'answer', username, round: String(active.askedAt), correct }).catch(() => {});
    }
    if (!correct) return false;

    awardTriviaWinner(username);
    return true;
  }, [awardTriviaWinner, persistStreamSession, recognition]);

  const tryRoastTriviaCheat = useCallback((username: string, displayName: string, message: string) => {
    if (isFullyMuted()) return false;
    const active = activeTriviaRef.current;
    if (!active || active.answered) return false;
    if (Date.now() - active.askedAt > TRIVIA_ANSWER_WINDOW_MS) return false;

    const cheatKind = detectElroyTriviaCheat(message, active.question, active.answers);
    if (!cheatKind) return false;

    rememberUser(username, displayName, { type: 'mention', message }, controlHeaders());

    void queueBongLogic(
      buildTriviaCheatRoastPrompt(username, message, active.question, cheatKind),
      username,
    );
    return true;
  }, [buildTriviaCheatRoastPrompt, controlHeaders, queueBongLogic]);

  const runStreamCheckin = useCallback(async () => {
    if (isFullyMuted() || !streamLiveRef.current) return;
    const { streamStatus, viewerCount } = await fetchStreamStatus();
    if (optionalPost()) void queueBongLogic(buildStreamCheckinPrompt(viewerCount, streamStatus));
  }, [buildStreamCheckinPrompt, fetchStreamStatus, queueBongLogic, optionalPost]);

  const sayBlackjackLines = useCallback((lines: string[]) => {
    for (const line of groupGameLines(lines)) void sayChat(line);
  }, [sayChat]);

  const blackjackPendingDareRef = useRef<Set<string>>(new Set());
  // Which casino tables need ticking. Start true so the first tick syncs with Redis after a reload;
  // a tick that reports idle turns it off, and any player command turns it back on.
  const trackGameActivity = useCallback((
    game: 'blackjack' | 'roulette' | 'pick3' | 'pick4',
    action: string,
    data: { active?: boolean } | null,
  ) => {
    if (action === 'tick') {
      if (data?.active === false) gameActiveRef.current[game] = false;
      if (typeof data?.active === 'boolean') {
        const open = data.active;
        setWidgetTables((prev) => (prev[game] === open ? prev : { ...prev, [game]: open }));
      }
    } else {
      gameActiveRef.current[game] = true;
    }
  }, []);

  const postBlackjackAction = useCallback(async (payload: {
    action: string;
    username: string;
    displayName?: string;
    amount?: number;
    betInput?: string;
    message?: string;
    target?: string;
    isMod?: boolean;
  }) => {
    try {
      if (payload.action !== 'tick') trackGameActivity('blackjack', payload.action, null);
      const res = await fetch('/api/blackjack/action', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (payload.action === 'tick') trackGameActivity('blackjack', 'tick', data);
      if (Array.isArray(data.messages) && data.messages.length) {
        sayBlackjackLines(data.messages);
      }
      return data;
    } catch (error) {
      console.warn('Blackjack action failed', error);
      return null;
    }
  }, [controlHeaders, sayBlackjackLines, trackGameActivity]);

  const tryCompleteDareRitual = useCallback((
    username: string,
    displayName: string,
    message: string,
  ) => {
    if (!streamLiveRef.current || isFullyMuted()) return;
    const login = username.toLowerCase();
    if (!blackjackPendingDareRef.current.has(login)) return;
    void postBlackjackAction({
      action: 'dareComplete',
      username,
      displayName,
      message,
    }).then((data) => {
      if (data?.ok || data?.error === 'no pending dare') {
        blackjackPendingDareRef.current.delete(login);
      }
    });
  }, [postBlackjackAction]);

  const tickBlackjackTable = useCallback(() => {
    if (!streamLiveRef.current || isFullyMuted() || !gameActiveRef.current.blackjack) return;
    void postBlackjackAction({ action: 'tick', username: 'elroy', displayName: 'Elroy' });
  }, [postBlackjackAction]);

  const postRouletteAction = useCallback(async (payload: {
    action: string;
    username: string;
    displayName?: string;
    betInput?: string;
    choice?: string;
    isMod?: boolean;
  }) => {
    try {
      if (payload.action !== 'tick') trackGameActivity('roulette', payload.action, null);
      const res = await fetch('/api/roulette/action', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (payload.action === 'tick') trackGameActivity('roulette', 'tick', data);
      if (Array.isArray(data.messages) && data.messages.length) {
        sayBlackjackLines(data.messages);
      }
      return data;
    } catch (error) {
      console.warn('Roulette action failed', error);
      return null;
    }
  }, [controlHeaders, sayBlackjackLines, trackGameActivity]);

  const tickRouletteTable = useCallback(() => {
    if (!streamLiveRef.current || isFullyMuted() || !gameActiveRef.current.roulette) return;
    void postRouletteAction({ action: 'tick', username: 'elroy', displayName: 'Elroy' });
  }, [postRouletteAction]);

  const postPickAction = useCallback(async (payload: {
    action: string;
    game: 'pick3' | 'pick4';
    username: string;
    displayName?: string;
    betType?: string;
    digits?: string;
    betInput?: string;
    isMod?: boolean;
  }) => {
    try {
      if (payload.action !== 'tick') trackGameActivity(payload.game, payload.action, null);
      const res = await fetch('/api/pick-numbers/action', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (payload.action === 'tick') trackGameActivity(payload.game, 'tick', data);
      if (Array.isArray(data.messages) && data.messages.length) {
        sayBlackjackLines(data.messages);
      }
      return data;
    } catch (error) {
      console.warn('Pick numbers action failed', error);
      return null;
    }
  }, [controlHeaders, sayBlackjackLines, trackGameActivity]);

  const tickPickGames = useCallback(() => {
    if (!streamLiveRef.current || isFullyMuted()) return;
    if (gameActiveRef.current.pick3) {
      void postPickAction({ action: 'tick', game: 'pick3', username: 'elroy', displayName: 'Elroy' });
    }
    if (gameActiveRef.current.pick4) {
      void postPickAction({ action: 'tick', game: 'pick4', username: 'elroy', displayName: 'Elroy' });
    }
  }, [postPickAction]);

  const announceCommandHelp = useCallback(() => {
    if (!streamLiveRef.current || isFullyMuted()) return;
    const now = Date.now();
    const videos = videoStatus.current;
    if (videos.open && now - videos.at < 15000 && now - videos.invited >= 4 * COMMAND_HELP_INTERVAL_MS) {
      videos.invited = now;
      void sayChat(VIDEO_INVITE);
      return;
    }
    if (now - requestsOpenAt.current <= 20_000 && now - lastInviteAt.current >= 3 * COMMAND_HELP_INTERVAL_MS) {
      lastInviteAt.current = now;
      void sayChat(SONG_REQUEST_INVITE);
      return;
    }
    const message = buildPeriodicCommandHelpMessage(commandHelpIndexRef.current);
    commandHelpIndexRef.current += 1;
    void sayChat(message);
  }, [sayChat]);

  const announceCommandsLink = useCallback((username: string) => {
    if (isFullyMuted()) return;
    const url = commandsPageUrlRef.current || buildCommandsPageUrl(
      typeof window !== 'undefined' ? window.location.origin : undefined,
    );
    void sayChat(buildCommandsChatReply(username, url));
  }, [sayChat]);

  const maybePostToChat = useCallback(async () => {
    const now = Date.now();
    const start = streamStartedAtRef.current;
    if (!start || now - start < CHAT_INTERVAL_MS) return;
    // Let the panel that is loading on the same tick go first. A stalled
    // request cannot hold up chat indefinitely.
    if (now - boardLoadingAt.current < 4000 && !Object.values(boardHistory.current).some(h => now - h.at < 2 * CHAT_INTERVAL_MS)) return;
    // A reminder takes the same slot as a comment. Keep prompts for busier chat.
    const busy = pacing.current.messages >= 3;
    const helpDue = busy && now - lastCommandHelpAtRef.current >= COMMAND_HELP_INTERVAL_MS;
    if (!optionalPost(1)) return;
    if (busy && now - start >= 20 * 60_000 && now - lastSupportCheck.current >= 3600000) {
      lastSupportCheck.current = now;
      const support = await fetch('/api/emotes', { method: 'POST', headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'support' }) }).then(r => r.ok ? r.json() : null).catch(() => null);
      if (isFullyMuted() || !streamLiveRef.current || start !== streamStartedAtRef.current ||
          (recentElroyOutboundRef.current.at(-1)?.at ?? 0) >= now || Object.values(gameActiveRef.current).some(Boolean) ||
          (activeTriviaRef.current && !activeTriviaRef.current.answered)) return;
      if (support?.message) return void sayChat(support.message);
    }
    if (helpDue) {
      lastCommandHelpAtRef.current = now;
      announceCommandHelp();
    } else {
      void queueBongLogic(buildChatAwarePrompt(now - CHAT_INTERVAL_MS), undefined, undefined, undefined, true);
    }
  }, [announceCommandHelp, buildChatAwarePrompt, optionalPost, queueBongLogic, controlHeaders, sayChat]);

  const handleBlackjackCommand = useCallback((
    cmd: string,
    username: string,
    displayName: string,
    normalizedChannel: string,
    isMod: boolean,
    rawMessage: string,
  ) => {
    if (!streamLiveRef.current || isFullyMuted()) return;
    const login = username.toLowerCase();
    if (login === normalizedChannel || login === 'wizebot') return;

    const activeTrivia = activeTriviaRef.current;
    if (activeTrivia && !activeTrivia.answered && (cmd === 'bj' || cmd === 'blackjack')) {
      void sayChat(`@${username} trivia's live — wait for the next round to open blackjack.`);
      return;
    }

    if (cmd === 'bj' || cmd === 'blackjack') {
      void postBlackjackAction({ action: 'join', username, displayName });
      return;
    }
    if (cmd === 'bet') {
      const match = rawMessage.trim().match(/^!bet\s+(\S+)$/i);
      if (!match) {
        void sayChat(`@${username} use !bet <amount> or !bet all`);
        return;
      }
      void postBlackjackAction({
        action: 'bet',
        username,
        displayName,
        betInput: match[1],
      });
      return;
    }
    if (cmd === 'double' || cmd === 'dd') {
      void postBlackjackAction({ action: 'double', username, displayName });
      return;
    }
    if (cmd === 'hit' || cmd === 'h') {
      void postBlackjackAction({ action: 'hit', username, displayName });
      return;
    }
    if (cmd === 'stand' || cmd === 's') {
      void postBlackjackAction({ action: 'stand', username, displayName });
      return;
    }
    if (cmd === 'table' || cmd === 'bjtable') {
      void postBlackjackAction({ action: 'table', username, displayName });
      return;
    }
    if (cmd === 'chips') {
      void postBlackjackAction({ action: 'chips', username, displayName });
      return;
    }
    if (cmd === 'dare') {
      void postBlackjackAction({ action: 'dare', username, displayName }).then((data) => {
        if (data?.ok) blackjackPendingDareRef.current.add(login);
      });
      return;
    }
    if (cmd === 'loan') {
      void postBlackjackAction({ action: 'loan', username, displayName });
      return;
    }
    if (cmd === 'debt') {
      void postBlackjackAction({ action: 'debt', username, displayName });
      return;
    }
    if (cmd === 'bjtop' || cmd === 'bjlb') {
      void postBlackjackAction({ action: 'leaders', username, displayName });
      return;
    }
    if (cmd === 'give') {
      const [, target = '', amount = ''] = rawMessage.trim().split(/\s+/);
      void postBlackjackAction({ action: 'give', username, displayName, target, betInput: amount });
      return;
    }
    if (cmd === 'bjstop' && isMod) {
      void postBlackjackAction({ action: 'stop', username, displayName, isMod: true });
    }
  }, [postBlackjackAction, sayChat]);

  const handleRouletteCommand = useCallback((
    cmd: string,
    username: string,
    displayName: string,
    isMod: boolean,
    rawMessage: string,
  ) => {
    if (!streamLiveRef.current || isFullyMuted()) return;

    if (cmd === 'roulette' || cmd === 'spin') {
      void postRouletteAction({ action: 'open', username, displayName });
      return;
    }
    if (cmd === 'rtable' || cmd === 'rstatus') {
      void postRouletteAction({ action: 'status', username, displayName });
      return;
    }
    if (cmd === 'rstop' && isMod) {
      void postRouletteAction({ action: 'stop', username, displayName, isMod: true });
      return;
    }
    if (cmd === 'rbet') {
      const match = rawMessage.trim().match(/^!rbet\s+(\S+)\s+(\S+)$/i);
      if (!match) {
        void sayChat(`@${username} use !rbet red/black/odd/even/0-36 <amount>`);
        return;
      }
      void postRouletteAction({
        action: 'bet',
        username,
        displayName,
        choice: match[1],
        betInput: match[2],
      });
    }
  }, [postRouletteAction, sayChat]);

  const handlePickCommand = useCallback((
    game: 'pick3' | 'pick4',
    cmd: string,
    username: string,
    displayName: string,
    isMod: boolean,
    rawMessage: string,
  ) => {
    if (!streamLiveRef.current || isFullyMuted()) return;

    const openCmd = game === 'pick3' ? 'pick3' : 'pick4';
    const betPrefix = game === 'pick3' ? '!p3bet' : '!p4bet';

    if (cmd === openCmd || cmd === (game === 'pick3' ? 'p3' : 'p4')) {
      void postPickAction({ action: 'open', game, username, displayName });
      return;
    }
    if (cmd === `${game}table` || cmd === (game === 'pick3' ? 'p3table' : 'p4table')) {
      void postPickAction({ action: 'status', game, username, displayName });
      return;
    }
    if (cmd === `${game}stop` || cmd === (game === 'pick3' ? 'p3stop' : 'p4stop')) {
      if (!isMod) return;
      void postPickAction({ action: 'stop', game, username, displayName, isMod: true });
      return;
    }
    if (cmd === (game === 'pick3' ? 'p3bet' : 'p4bet')) {
      const match = rawMessage.trim().match(new RegExp(`^${betPrefix}\\s+(\\S+)\\s+(\\d+)\\s+(\\S+)$`, 'i'));
      if (!match) {
        const pairHint = game === 'pick4' ? '/mid' : '';
        void sayChat(`@${username} use ${betPrefix} straight/box/combo/front${pairHint}/back <num> <amt>`);
        return;
      }
      void postPickAction({
        action: 'bet',
        game,
        username,
        displayName,
        betType: match[1],
        digits: match[2],
        betInput: match[3],
      });
    }
  }, [postPickAction, sayChat]);

  const startStreamMonitoring = useCallback(() => {
    if (!streamPollRef.current) {
      void pollStreamLive();
      streamPollRef.current = setInterval(() => {
        void pollStreamLive();
      }, STREAM_POLL_MS);
    }
    if (!streamCheckinRef.current) {
      streamCheckinRef.current = setInterval(() => {
        void runStreamCheckin();
      }, STREAM_CHECKIN_MS);
    }
    if (!triviaPollRef.current) {
      triviaPollRef.current = setInterval(() => {
        runTriviaCycle();
        void maybePostToChat();
      }, TRIVIA_CHECK_MS);
    }
    if (!blackjackPollRef.current) {
      blackjackPollRef.current = setInterval(() => {
        tickBlackjackTable();
      }, BLACKJACK_TICK_MS);
    }
    if (!roulettePollRef.current) {
      roulettePollRef.current = setInterval(() => {
        tickRouletteTable();
      }, ROULETTE_TICK_MS);
    }
    if (!pickPollRef.current) {
      pickPollRef.current = setInterval(() => {
        tickPickGames();
      }, PICK_TICK_MS);
    }
    if (!spotifyPollRef.current) {
      void pollSpotifyNowPlaying();
      spotifyPollRef.current = setInterval(() => {
        void pollSpotifyNowPlaying();
      }, SPOTIFY_POLL_MS);
    }
  }, [maybePostToChat, pollStreamLive, pollSpotifyNowPlaying, runStreamCheckin, runTriviaCycle, tickBlackjackTable, tickPickGames, tickRouletteTable]);

  const stopStreamMonitoring = useCallback(() => {
    if (streamPollRef.current) {
      clearInterval(streamPollRef.current);
      streamPollRef.current = null;
    }
    if (streamCheckinRef.current) {
      clearInterval(streamCheckinRef.current);
      streamCheckinRef.current = null;
    }
    if (triviaPollRef.current) {
      clearInterval(triviaPollRef.current);
      triviaPollRef.current = null;
    }
    if (blackjackPollRef.current) {
      clearInterval(blackjackPollRef.current);
      blackjackPollRef.current = null;
    }
    if (roulettePollRef.current) {
      clearInterval(roulettePollRef.current);
      roulettePollRef.current = null;
    }
    if (pickPollRef.current) {
      clearInterval(pickPollRef.current);
      pickPollRef.current = null;
    }
    if (spotifyPollRef.current) {
      clearInterval(spotifyPollRef.current);
      spotifyPollRef.current = null;
    }
    lastSpotifyTrackIdRef.current = null;
    activeTriviaRef.current = null;
    setWidgetTrivia(null);
    setWidgetTrack(null);
    setWidgetTables({ blackjack: false, roulette: false, pick3: false, pick4: false });
    triviaAskInFlightRef.current = false;
    streamLiveRef.current = false;
  }, []);

  const checkFollowTime = useCallback(async (user: string, target = '', host = false) => {
    if (isFullyMuted() || isRankingBot(user) || Date.now() - lastFollowCheck.current < 5000) return;
    lastFollowCheck.current = Date.now();
    const login = (target || user).toLowerCase().replace(/^@/, '');
    if ((host && !target) || !/^[a-z0-9_]{1,25}$/.test(login) || isRankingBot(login) || isOffensiveUsername(login)) {
      return void sayChat('Try !followtime @viewer with a Twitch username.');
    }
    const client = clientRef.current;
    let line: string;
    try {
      const res = await fetchWithTimeout('/api/twitch/follow-info?username=' + login,
        { headers: controlHeaders(), cache: 'no-store' }, 8000);
      if (!res.ok) throw new Error();
      const data = await res.json();
      line = data.following
        ? '@' + login + ' • Following for ' + data.tenure + ' (since ' + data.since + '). Thanks for being here!'
        : 'Twitch has no current follow date for @' + login + '.';
    } catch {
      line = 'I couldn’t verify the follow date for @' + login + ' right now. Try again in a minute.';
      lastFollowCheck.current = Date.now() + 55_000;
    }
    if (!isFullyMuted() && clientRef.current === client) void sayChat(line);
  }, [controlHeaders, sayChat]);

  const handleElroyMention = useCallback((
    username: string,
    displayName: string,
    message: string,
    isBroadcaster = false,
    viewerId?: string,
  ) => {
    if (isFullyMuted()) return;
    const normalizedUser = username.toLowerCase();
    rememberUser(username, displayName, { type: 'mention', message }, controlHeaders());

    const lower = message.toLowerCase();
    const looksLikeSongQuestion = /\b(now\s+playing|what('?s)?\s+playing|playing\s+now|song\s+playing|what\s+song|what\s+track|current\s+song|current\s+track|what\s+music|what\s+music\s+is)\b/.test(lower);
    const looksLikeStreamQuestion = /\b(what('?s)?\s+(the\s+)?(title|stream|game|category)|what\s+are\s+we\s+playing|what\s+game|what\s+category)\b/.test(lower);
    if (looksLikeStreamQuestion) {
      void announceStreamMetadata(username);
      return;
    }
    if (looksLikeSongQuestion) {
      void requestSpotifyComment(username);
      return;
    }

    // One viewer can't monopolize Elroy (or the AI budget) by spamming his name.
    const now = Date.now();
    const lastReplyAt = lastMentionReplyByUserRef.current.get(normalizedUser) ?? 0;
    if (!isBroadcaster) {
      if (now - lastReplyAt < MENTION_USER_COOLDOWN_MS) return;
      const recent = (mentionHistoryByUserRef.current.get(normalizedUser) ?? [])
        .filter((at) => now - at < MENTION_BURST_WINDOW_MS);
      if (recent.length >= MENTION_BURST_LIMIT) return;
      mentionHistoryByUserRef.current.set(normalizedUser, [...recent, now]);
    }
    lastMentionReplyByUserRef.current.set(normalizedUser, now);
    if (asksFollowTime(message)) return void checkFollowTime(normalizedUser, '', isBroadcaster);
    void queueBongLogic(buildMentionPrompt(username, message, isBroadcaster), username, username, viewerId);
  }, [announceStreamMetadata, buildMentionPrompt, checkFollowTime, controlHeaders, queueBongLogic, requestSpotifyComment]);

  const handleLRoyMisname = useCallback((username: string, displayName: string, message: string) => {
    if (isFullyMuted()) return;
    rememberUser(username, displayName, { type: 'mention', message }, controlHeaders());
    void queueBongLogic(buildLRoyRoastPrompt(username, message), username);
  }, [buildLRoyRoastPrompt, controlHeaders, queueBongLogic]);

  const announceAboutMe = useCallback(async (username: string) => {
    try {
      const res = await fetch(`/api/users/aboutme?username=${encodeURIComponent(username)}`, {
        headers: controlHeaders(),
      });
      if (!res.ok) throw new Error('aboutme lookup failed');
      const data = await res.json();
      const text = typeof data.text === 'string' && data.text.trim()
        ? data.text.trim()
        : `Still getting to know you — mention me or win trivia so I can build your file.`;
      void sayChat(`@${username} ${text}`);
    } catch (error) {
      console.warn('!aboutme failed', error);
      void sayChat(`@${username} I cannot pull your file right now — try again in a bit.`);
    }
  }, [controlHeaders, sayChat]);

  const announceTriviaLeaderboard = useCallback(async (user?: string) => {
    try {
      const res = await fetch('/api/trivia/leaders');
      if (!res.ok) throw new Error('leader lookup failed');
      const leaders = await res.json();
      const message = formatTriviaLeaderboardChatMessage(leaders);
      void sayChat(user ? `@${user} ${message}` : message);
    } catch (error) {
      console.warn('Trivia leaderboard command failed', error);
      void sayChat(user ? `@${user} leaderboard unavailable right now.` : 'Leaderboard unavailable right now.');
    }
  }, [sayChat]);

  const resolveChannelRewards = useCallback(async () => {
    try {
      const res = await fetch('/api/twitch/rewards', { headers: controlHeaders(), cache: 'no-store' });
      const data = await res.json() as { roast?: string; ask?: string; error?: string };
      rewardIdsRef.current = { roast: data.roast, ask: data.ask };
      if (data.error) console.info('Channel-point rewards:', data.error);
      else console.info('Channel-point rewards:', rewardIdsRef.current);
    } catch (error) {
      console.warn('Channel-point reward lookup failed', error);
    }
  }, [controlHeaders]);

  /** Returns true when the message was a Roast Me / Ask Elroy redemption and has been handled. */
  const tryHandleRewardRedemption = useCallback((
    tags: tmi.ChatUserstate,
    username: string,
    message: string,
  ) => {
    const rewardId = (tags as Record<string, string | undefined>)['custom-reward-id'];
    if (!rewardId) return false;
    const { roast, ask } = rewardIdsRef.current;
    if (rewardId !== roast && rewardId !== ask) return false;
    if (isFullyMuted()) {
      void sayChat(`@${username} Elroy's muted right now — ask the mods to refund your points.`);
      return true;
    }
    const prompt = rewardId === roast
      ? buildRoastRedeemPrompt(username, message)
      : buildAskRedeemPrompt(username, message);
    void queueBongLogic(prompt, username, username);
    return true;
  }, [buildAskRedeemPrompt, buildRoastRedeemPrompt, queueBongLogic, sayChat]);

  const postSongRequestAction = useCallback(async (payload: SongRequestAction) => {
    try {
      const res = await fetch('/api/spotify/requests', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({})) as Partial<SongRequestResult>;
      if (data.ok && payload.action === 'request' && streamLiveRef.current) {
        const login = payload.username.trim().toLowerCase();
        for (const [name, menu] of songPicks.current) if (menu.expires <= Date.now()) songPicks.current.delete(name);
        if (data.pickMenu) songPicks.current.set(login, data.pickMenu);
        else songPicks.current.delete(login);
        persistStreamSession();
      }
      if (payload.action === 'vote' && ballotRef.current?.trackId === payload.trackId) {
        if (!data.ok) voteChoices.current.delete(payload.username);
        if (data.messages?.length) ballotRef.current = null;
        setWidgetTrack(prev => prev ? { ...prev, votes: data.votes } : prev);
      }
      const turnedOff = payload.action === 'break' || (payload.action === 'toggle' && !payload.enabled);
      if (data.ok && (turnedOff || payload.action === 'hold' || payload.action === 'skip' || payload.action === 'protect')) {
        ballotRef.current = null;
        voteChoices.current.clear();
        setWidgetTrack(prev => prev ? {
          ...prev, votes: undefined, availability: turnedOff ? 'off' : prev.availability,
          protectedTrack: payload.action === 'protect' || (payload.action !== 'toggle' && prev.protectedTrack),
        } : prev);
      }
      if (data.ok && (payload.action === 'break' || payload.action === 'toggle' || payload.action === 'hold' || payload.action === 'resume' || payload.action === 'pin')) {
        requestsOpenAt.current = 0;
        if (turnedOff) {
          requestsEnabledAt.current = 0;
          songPicks.current.clear();
          persistStreamSession();
        }
        if (data.messages?.includes(SONG_REQUEST_INVITE)) {
          lastInviteAt.current = Date.now();
          lastCommandHelpAtRef.current = Date.now();
        }
        if (payload.action === 'toggle' && payload.enabled) void pollSpotifyNowPlaying();
      }
      for (const line of data.messages ?? []) {
        if (line.trim()) void sayChat(line);
      }
    } catch (error) {
      console.warn('Song request failed', error);
    }
  }, [controlHeaders, persistStreamSession, pollSpotifyNowPlaying, sayChat]);

  const announceTriviaSeason = useCallback(async (user: string) => {
    try {
      const res = await fetch('/api/trivia/season', { cache: 'no-store' });
      const data = await res.json() as { message?: string };
      if (!res.ok || !data.message) throw new Error('season lookup failed');
      void sayChat(`@${user} ${data.message}`);
    } catch (error) {
      console.warn('Trivia season command failed', error);
      void sayChat(`@${user} all-time standings unavailable right now.`);
    }
  }, [sayChat]);

  const stopBotSessionHeartbeat = useCallback(() => {
    if (botSessionHeartbeatRef.current) {
      clearInterval(botSessionHeartbeatRef.current);
      botSessionHeartbeatRef.current = null;
    }
  }, []);

  const releaseBotSessionLock = useCallback(async () => {
    stopBotSessionHeartbeat();
    const instanceId = botInstanceIdRef.current || getBotInstanceId();
    if (!instanceId) return;
    try {
      await fetch('/api/bot/session', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'release', instanceId }),
        keepalive: true,
      });
    } catch (error) {
      console.warn('Bot session release failed', error);
    }
  }, [controlHeaders, stopBotSessionHeartbeat]);

  const claimBotSessionLock = useCallback(async () => {
    const instanceId = getBotInstanceId();
    botInstanceIdRef.current = instanceId;
    try {
      const res = await fetch('/api/bot/session', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'claim', instanceId }),
      });
      if (res.status === 401) {
        setBotBlockReason(
          overlayAuthStatus === 'rejected'
            ? 'Control key rejected — your URL controlKey does not match ELROY_CONTROL_SECRET in Vercel. Fix the env var or URL, redeploy if needed.'
            : 'Overlay not authorized. Add ?controlKey=YOUR_SECRET to the browser source URL — must match ELROY_CONTROL_SECRET in Vercel.',
        );
        return false;
      }
      if (res.status === 409) {
        setBotBlockReason('Another Elroy is already running. Close the other browser tab or OBS browser source.');
        return false;
      }
      if (!res.ok) {
        setBotBlockReason('Could not start Elroy session. Try again in a few seconds.');
        return false;
      }
      setBotBlockReason(null);
      return true;
    } catch (error) {
      console.warn('Bot session claim failed', error);
      setBotBlockReason('Could not reach Elroy session service.');
      return false;
    }
  }, [controlHeaders, overlayAuthStatus]);

  const disconnectBotClient = useCallback(async (announceUser?: string) => {
    const client = clientRef.current;
    if (client) {
      try {
        if (announceUser) {
          await sayChat(`@${announceUser} Elroy is off.`);
        }
        await client.disconnect();
      } catch (e) {
        console.warn(e);
      }
      clientRef.current = null;
    }
    stopFollowerPolling();
    stopChannelEventPolling();
    stopPowerupRedemptionPolling();
    stopStreamMonitoring();
    stopMuteCountdown();
    isActiveRef.current = false;
    setIsActive(false);
  }, [sayChat, stopChannelEventPolling, stopFollowerPolling, stopPowerupRedemptionPolling, stopStreamMonitoring, stopMuteCountdown]);

  const stopBot = useCallback(async (announceUser?: string) => {
    startupStoppedRef.current = true;
    await releaseBotSessionLock();
    await disconnectBotClient(announceUser);
  }, [disconnectBotClient, releaseBotSessionLock]);

  useEffect(() => {
    stopBotRef.current = stopBot;
  }, [stopBot]);

  const stopBotForSessionLoss = useCallback(async () => {
    stopBotSessionHeartbeat();
    setBotBlockReason('Another Elroy instance took over. Close duplicate tabs or OBS sources.');
    await disconnectBotClient();
  }, [disconnectBotClient, stopBotSessionHeartbeat]);

  const startBotSessionHeartbeat = useCallback(() => {
    stopBotSessionHeartbeat();
    botSessionHeartbeatRef.current = setInterval(() => {
      void (async () => {
        const instanceId = botInstanceIdRef.current || getBotInstanceId();
        if (!instanceId || !isActiveRef.current) return;
        try {
          const res = await fetch('/api/bot/session', {
            method: 'POST',
            headers: controlHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'heartbeat', instanceId }),
          });
          if (res.status === 409) {
            await stopBotForSessionLoss();
          }
        } catch (error) {
          console.warn('Bot session heartbeat failed', error);
        }
      })();
    }, BOT_SESSION_HEARTBEAT_MS);
  }, [controlHeaders, stopBotForSessionLoss, stopBotSessionHeartbeat]);

  const startBot = async () => {
    if (isActiveRef.current) return;
    if (!(await claimBotSessionLock())) return;

    const chan = process.env.NEXT_PUBLIC_TWITCH_CHANNEL!;
    const normalizedChannel = chan.toLowerCase().replace(/^#/, '');
    await seedElroySpeakerLogins();
    setRuntimeHud((prev) => ({ ...prev, irc: 'connecting…' }));
    const client = new tmi.Client({
      connection: { reconnect: true, secure: true },
      channels: [chan],
    });
    client.on('connected', () => {
      setRuntimeHud((prev) => ({ ...prev, irc: 'connected — listening' }));
    });
    client.on('disconnected', (reason: string) => {
      setRuntimeHud((prev) => ({
        ...prev,
        irc: reason ? `disconnected (${reason})` : 'disconnected',
      }));
    });
    client.on('message', (_c: string, t: tmi.ChatUserstate, m: string, s: boolean) => {
      if (s) return;
      const username = t.username || 'viewer';
      const displayName = t['display-name'] || username;
      const normalizedUser = username.toLowerCase();
      const isBroadcaster = normalizedUser === normalizedChannel;

      if (moderateOffensiveChatter(username, displayName, t['user-id'])) return;

      if (isElroyChatSpeaker(t, normalizedUser, normalizedChannel, m)) return;

      if (t.id && t.emotes && !isRankingBot(normalizedUser) && !m.trimStart().startsWith('!')) {
        const uses = emoteUses(m, t.emotes);
        if (uses.length) void fetch('/api/emotes', { method: 'POST', headers: controlHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'count', messageId: t.id, uses }) }).catch(() => {});
      }

      if (streamLiveRef.current && !isFullyMuted() && !isRankingBot(normalizedUser)) {
        const pick = songPickReply(songPicks.current, normalizedUser, m);
        if (pick) {
          m = pick;
          persistStreamSession();
        } else if (Date.now() - requestsEnabledAt.current <= 20_000 && isYouTubeLink(m)) {
          m = '!sr ' + m.trim();
        }
      }
      const commandOnly = m.trimStart().startsWith('!');
      if (streamLiveRef.current && !isBroadcaster && !isRankingBot(normalizedUser) && !commandOnly && m.trim()) {
        const pace = pacing.current;
        if (Date.now() - pace.lastViewer > CHAT_INTERVAL_MS) pace.messages = 0;
        pace.messages++;
        pace.lastViewer = Date.now();
      }
      if (t.username && !isBroadcaster && !isRankingBot(normalizedUser) && m.trim() && (!commandOnly || streamLiveRef.current)) {
        const now = Date.now();
        const creditKey = (streamLiveRef.current ? 'live:' : 'offline:') + (commandOnly ? 'cmd:' : '') + normalizedUser;
        if (now - (lastRankCredit.current.get(creditKey) ?? 0) >= 10_000) {
          lastRankCredit.current.set(creditKey, now);
          const first = (t as Record<string, unknown>)['first-msg'];
          const round = activeTriviaRef.current;
          const announce = !isFullyMuted() && !commandOnly && (!round || round.answered) && !mentionsElroy(m);
          void fetch('/api/viewer-ranks', { method: 'POST', headers: controlHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ username: normalizedUser, userId: t['user-id'], live: streamLiveRef.current,
              announce, command: commandOnly, firstTime: first === true || first === '1' }) })
            .then(async res => {
              if (res.status !== 200) return;
              const card: Spotlight = await res.json();
              if (streamLiveRef.current && clientRef.current === client) celebrateViewer(card, true);
            }).catch(() => {});
        }
      }

      if (isShutElroyPowerUpRedemption(m, t)) {
        enterFullMute(username);
        return;
      }

      if (tryHandleRewardRedemption(t, username, m)) {
        rememberChatLine(username, m);
        return;
      }

      const isWizebot = normalizedUser === 'wizebot';

      if (!m.startsWith('!')) {
        if (!isWizebot) {
          tryCompleteDareRitual(username, displayName, m);
        }

        if (!isWizebot && tryRoastTriviaCheat(username, displayName, m)) {
          rememberChatLine(username, m);
          return;
        }

        if (!isWizebot && tryHandleTriviaAnswer(username, m)) {
          rememberChatLine(username, m);
          return;
        }

        rememberChatLine(username, m);

        if (!isWizebot) {
          if (misnamesElroyAsLRoy(m)) {
            handleLRoyMisname(username, displayName, m);
          } else if (mentionsElroy(m) || Array.from(m.matchAll(/@([a-z0-9_]+)/gi)).some(([, login]) => elroySpeakerLoginsRef.current.has(login.toLowerCase()) && login.toLowerCase() !== normalizedChannel)) {
            handleElroyMention(username, displayName, m, isBroadcaster, t['user-id']);
          }
        }
      }
      const command = parseChatCommand(m);
      if (!command) return;
      if (isFullyMuted() && !COMMANDS_ALLOWED_WHILE_MUTED.has(command.id)) return;
      const isMod = t.mod === true || isBroadcaster;
      const arg = command.args.join(' ');

      switch (command.id) {
        case 'vr': case 'vrqueue': case 'vrvote': case 'vrremove': case 'vskip': case 'fire': case 'trash': case 'vrtop': {
          if (!t.username || isRankingBot(normalizedUser)) return;
          const publicList = command.id === 'vrqueue' || command.id === 'vrtop';
          const key = publicList ? command.id : command.id + ':' + normalizedUser;
          const now = Date.now();
          for (const [k, at] of songInfoTimes.current) if (now - at > 20000) songInfoTimes.current.delete(k);
          if (!isMod && now - (songInfoTimes.current.get(key) ?? 0) < (publicList ? 15000 : 3000)) return;
          songInfoTimes.current.set(key, now);
          void fetch('/api/videos', { method:'POST', headers: controlHeaders({ 'Content-Type':'application/json' }),
            body: JSON.stringify({ action:'chat', command:command.id, username:normalizedUser, mod:isMod, arg }) })
            .then(r => r.ok ? r.json() : null).then(result => {
              if (!result?.message || isFullyMuted() || clientRef.current !== client) return;
              if (result.message === VIDEO_INVITE) videoStatus.current.invited = Date.now();
              void sayChat(result.message);
            }).catch(() => {});
          return;
        }
        case 'emotes':
          if (Date.now() - lastEmoteCommand.current < 30_000) return;
          lastEmoteCommand.current = Date.now();
          return void readEmotes().then(board => {
            if (!isFullyMuted()) void sayChat(board.message);
          }).catch(() => {});
        case 'callme': case 'birthday': case 'favorite': case 'entrance': case 'respect':
          if (t['user-id'] && !isRankingBot(normalizedUser)) void preferenceCommand(command.id, normalizedUser, t['user-id'], arg);
          return;
        case 'ranks': case 'bounty': return void communityCommand(command.id, arg);
        case 'stats': return void communityCommand('stats', isMod && arg ? arg : normalizedUser);
        case 'followtime': return void checkFollowTime(normalizedUser, isMod ? arg : '', isBroadcaster);
        case 'goal': case 'hall': case 'weekly': case 'rival': case 'records':
          return void communityCommand(command.id, normalizedUser, arg);
        case 'sucks': case 'keep': {
          const ballot = ballotRef.current;
          if (!streamLiveRef.current || !ballot || !t.username || isRankingBot(normalizedUser)) return;
          if (voteChoices.current.get(normalizedUser) === command.id) return;
          voteChoices.current.set(normalizedUser, command.id);
          return void postSongRequestAction({ action: 'vote', username: normalizedUser, choice: command.id, ...ballot });
        }
        case 'answer': return void tryHandleTriviaAnswer(normalizedUser, arg, true);
        case 'spotlight': return isMod ? void communityCommand('spotlight', arg) : undefined;
        case 'leaderboard': return void announceTriviaLeaderboard(username);
        case 'season': return void announceTriviaSeason(username);
        case 'aboutme': return void announceAboutMe(username);
        case 'commands': return void announceCommandsLink(username);
        case 'trivia': return void handleTriviaRequest(username, m);
        case 'np': return void requestSpotifyComment(username);
        case 'mysongs': case 'save': case 'favorites': case 'recent': case 'lastsong': case 'dj': case 'djs': case 'songofthestream': {
          const personal = ['save', 'favorites', 'mysongs', 'dj'].includes(command.id);
          const key = personal ? normalizedUser + ':' + command.id : command.id;
          const now = Date.now();
          for (const [k, at] of songInfoTimes.current) if (now - at > 20000) songInfoTimes.current.delete(k);
          if (!isMod && now - (songInfoTimes.current.get(key) ?? 0) < (personal ? 5000 : 20000)) return;
          songInfoTimes.current.set(key, now);
          return void postSongRequestAction({ action: 'info', username: normalizedUser, command: command.id, page: Number(arg) || 1 });
        }
        case 'sr': {
          if (/youtu(?:be\.com|\.be)\//i.test(arg) && !isMod) {
            const key = normalizedUser + ':youtube';
            if (Date.now() - (songInfoTimes.current.get(key) ?? 0) < 10000) return;
            songInfoTimes.current.set(key, Date.now());
          }
          const arg0 = command.args[0]?.toLowerCase();
          if (arg0 === 'next' && command.args.length === 1) {
            if (!isMod && Date.now() - (songInfoTimes.current.get('next') ?? 0) < 15000) return;
            songInfoTimes.current.set('next', Date.now());
            return void postSongRequestAction({ action: 'info', command: 'next', username });
          }
          if (arg0 === 'standby') {
            if (isBroadcaster) void postSongRequestAction({ action: 'standby', username, target: command.args[1] ?? '' });
            return;
          }
          if (['rotation', 'max', 'limit', 'theme', 'block', 'blocked', 'unblock', 'shuffle', 'savequeue', 'loadqueue'].includes(arg0)) {
            if (isMod) void postSongRequestAction({ action: 'manage', username, isMod, command: arg });
            return;
          }
          if (command.args.length === 1 && arg0 === 'status') {
            if (!isMod && Date.now() - lastSongStatus.current < 20_000) return;
            lastSongStatus.current = Date.now();
            return void postSongRequestAction({ action: 'status', username });
          }
          if (arg0 === 'break' && isMod && command.args.length <= 2 && /^\d*$/.test(command.args[1] ?? '')) {
            return void postSongRequestAction({ action: 'break', username, isMod, minutes: Number(command.args[1] ?? 15) });
          }
          if (command.args.length === 1 && (arg0 === 'protect' || arg0 === 'pin' || arg0 === 'unpin' || arg0 === 'hold' || arg0 === 'resume' || arg0 === 'replay')) {
            if (isBroadcaster) void postSongRequestAction({ action: arg0, username });
            return;
          }
          if (isMod && command.args.length === 1 && (arg0 === 'on' || arg0 === 'off')) {
            return void postSongRequestAction({ action: 'toggle', username, isMod, enabled: arg0 === 'on' });
          }
          const role = isMod ? 'mod' : t.badges?.vip ? 'vip' : t.subscriber || t.badges?.subscriber || t.badges?.founder ? 'sub' : 'viewer';
          return void postSongRequestAction({ action: 'request', username, displayName, role, query: arg, numberReplies: true });
        }
        case 'queue': return void postSongRequestAction({ action: 'list', username });
        case 'wrongsong': return void postSongRequestAction({ action: 'wrongsong', username, displayName });
        case 'srremove': return void postSongRequestAction({ action: 'remove', username, isMod, target: arg });
        case 'skip': return void postSongRequestAction({ action: 'skip', username, isMod });
        case 'srclear': return void postSongRequestAction({ action: 'clear', username, isMod });
        case 'clip': return void handleClipCommand(username);
        case 'poll': return void handlePollCommand(username, m, isMod);
        case 'stream': return void announceStreamMetadata(username);

        case 'bj': case 'bet': case 'hit': case 'stand': case 'double': case 'table':
        case 'chips': case 'dare': case 'loan': case 'debt': case 'bjtop': case 'bjstop': case 'give':
          return handleBlackjackCommand(command.id, username, displayName, normalizedChannel, isMod, m);

        case 'roulette': case 'rtable': case 'rstop': case 'rbet':
          return handleRouletteCommand(command.id, username, displayName, isMod, m);

        case 'pick3': case 'p3table': case 'p3stop': case 'p3bet':
          return handlePickCommand('pick3', command.id, username, displayName, isMod, m);
        case 'pick4': case 'p4table': case 'p4stop': case 'p4bet':
          return handlePickCommand('pick4', command.id, username, displayName, isMod, m);

        case 'elroyoff':
          if (isMod) void stopBot(username);
          return;
        default: {
          const unhandled: never = command.id;
          console.warn('Command has no handler', unhandled);
        }
      }
    });

    (client as tmi.Client & { on(event: 'redeem', listener: (...args: unknown[]) => void): void }).on(
      'redeem',
      (_channel, username, rewardType) => {
        const cachedId = shutElroyPowerUpIdRef.current;
        if (cachedId && rewardType === cachedId && typeof username === 'string') {
          enterFullMute(username);
        }
      },
    );

    client.on('subscription', (_channel, username, _method, message, userstate) => {
      const tenure = subTenureFromTmiUserstate(userstate as Record<string, unknown>);
      const detail = formatSubCelebrationDetail({
        cumulativeMonths: tenure.cumulativeMonths ?? 1,
        streakMonths: tenure.streakMonths,
        tier: String(userstate['msg-param-sub-plan'] ?? ''),
        message: message?.trim(),
        kind: 'new',
      });
      celebrate('sub', username, detail, undefined, {
        cumulative_months: tenure.cumulativeMonths ?? 1,
        streak_months: tenure.streakMonths ?? 0,
        tier: userstate['msg-param-sub-plan'],
        is_gift: false,
      });
    });

    client.on('resub', (_channel, username, _streakMonths, message, userstate) => {
      const tenure = subTenureFromTmiUserstate(userstate as Record<string, unknown>);
      const detail = formatSubCelebrationDetail({
        cumulativeMonths: tenure.cumulativeMonths,
        streakMonths: tenure.streakMonths,
        tier: String(userstate['msg-param-sub-plan'] ?? ''),
        message: message?.trim(),
        kind: 'resub',
      });
      celebrate('sub', username, detail, undefined, {
        cumulative_months: tenure.cumulativeMonths ?? 0,
        streak_months: tenure.streakMonths ?? 0,
        tier: userstate['msg-param-sub-plan'],
      });
    });

    client.on('subgift', (_channel, username, _streakMonths, recipient, _methods, userstate) => {
      void recognition({ action: 'gift', username, id: userstate.id || username + ':' + recipient + ':' + Date.now() }).catch(() => {});
      celebrate('sub', username, formatSubCelebrationDetail({
        kind: 'gift',
        giftRecipient: recipient,
        tier: String(userstate['msg-param-sub-plan'] ?? ''),
      }), undefined, {
        tier: userstate['msg-param-sub-plan'],
        is_gift: true,
      });
    });

    client.on('submysterygift', (_channel: string, username: string, numbOfSubs: number) => {
      celebrate('sub', username, formatSubCelebrationDetail({
        kind: 'mystery_gift',
        giftCount: numbOfSubs,
      }));
    });

    client.on('cheer', (_channel: string, userstate: tmi.ChatUserstate, message: string) => {
      const username = userstate['display-name'] || userstate.username || 'viewer';
      const bits = Number.parseInt(userstate.bits || '0', 10);
      if (bits <= 0) return;
      const detail = message?.trim()
        ? `${bits} bits with message: "${message.trim()}"`
        : `${bits} bits`;
      celebrate('bits', username, detail, bits);
    });

    client.on('raided', (_channel: string, username: string, viewers: number) => {
      void handleRaid(username, viewers);
    });

    try {
      await client.connect();
      clientRef.current = client;
      isActiveRef.current = true;
      setIsActive(true);
      startBotSessionHeartbeat();
      await seedElroySpeakerLogins();
      restoreStreamSession();
      void ensureEventSubSubscription();
      void resolveChannelRewards();
      const foundPowerUp = await resolveShutElroyPowerUpId();
      if (foundPowerUp) {
        startPowerupRedemptionPolling();
      }
      startFollowerPolling();
      startChannelEventPolling();
      void pollBotControls();
      startStreamMonitoring();
    } catch (error) {
      console.error('Elroy failed to connect', error);
      await releaseBotSessionLock();
      setBotBlockReason('Elroy failed to connect to Twitch. Try again.');
    }
  };

  useEffect(() => {
    const onLeave = () => {
      const instanceId = botInstanceIdRef.current || getBotInstanceId();
      if (!instanceId || !isActiveRef.current) return;
      void fetch('/api/bot/session', {
        method: 'POST',
        headers: controlHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'release', instanceId }),
        keepalive: true,
      }).catch(() => {});
    };
    window.addEventListener('pagehide', onLeave);
    return () => window.removeEventListener('pagehide', onLeave);
  }, [controlHeaders]);

  useEffect(() => {
    if (!controlSecretReady || (overlayAuthStatus !== 'ok' && overlayAuthStatus !== 'open')) return;
    let cancelled = false;
    const connect = async () => {
      if (cancelled || startupStoppedRef.current || isActiveRef.current) return;
      if (sessionStorage.getItem(POST_UPDATE_DIAGNOSTICS_KEY) === '1') {
        sessionStorage.removeItem(POST_UPDATE_DIAGNOSTICS_KEY);
        setPostUpdateCheck(true);
        await runDiagnostics({ afterDeploy: true });
        setPostUpdateCheck(false);
      }
      if (cancelled || startupStoppedRef.current) return;
      await startBot();
      if (!cancelled && !startupStoppedRef.current && !isActiveRef.current) {
        timer = window.setTimeout(connect, 30_000);
      }
    };
    let timer = window.setTimeout(connect, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [controlSecretReady, overlayAuthStatus, runDiagnostics]);
  return (
    <div style={{ height: '100vh', padding: '60px', color: 'white', backgroundColor: 'transparent', fontFamily: 'sans-serif' }}>
      {showWidgets && isActive ? (
        <OverlayWidgets
          spotlight={searchParams.get('ranks') === 'off' ? null : spotlight}
          rankCard={rankCard}
          trivia={widgetTrivia}
          track={widgetTrack}
          tables={widgetTables}
          now={widgetNow}
        />
      ) : null}
      <div
        style={{
          display: !showHud && isActive ? 'none' : undefined,
          position: 'fixed',
          top: 20,
          right: 20,
          background: 'rgba(0,0,0,0.85)',
          padding: isActive ? '10px 14px' : '20px',
          borderRadius: '15px',
          border: '2px solid #9146FF',
          fontSize: isActive ? '14px' : '16px',
          lineHeight: 1.4,
          maxWidth: '420px',
          zIndex: 1000,
        }}
      >
        <div style={{ fontSize: isActive ? '13px' : '16px' }}>
          Brain: {diagnostics.chat} | Twitch: {diagnostics.twitch}
        </div>
        {isActive ? (
          <>
            <div style={{ color: '#7DD3FC', marginTop: '6px', fontSize: '12px' }}>
              IRC: {runtimeHud.irc}
            </div>
            <div style={{ color: '#7DD3FC', marginTop: '4px', fontSize: '12px' }}>
              Stream: {runtimeHud.stream}
            </div>
            <div style={{ color: '#A7F3D0', marginTop: '4px', fontSize: '12px' }}>
              Chat: {runtimeHud.chat}
            </div>
            {runtimeHud.mute ? (
              <div style={{ color: '#FCA5A5', marginTop: '4px', fontSize: '12px' }}>
                {runtimeHud.mute}
              </div>
            ) : null}
          </>
        ) : null}
        {postUpdateCheck ? (
          <div style={{ color: '#FFE08A', marginTop: '6px', fontSize: isActive ? '12px' : '14px' }}>
            Checking the bot after the update.
          </div>
        ) : null}
        {overlayAuthStatus === 'missing' ? (
          <div style={{ color: '#FFB4B4', marginTop: '8px', fontSize: isActive ? '12px' : '14px', lineHeight: 1.45 }}>
            Overlay locked — use <code style={{ color: '#FFE08A' }}>/embed/YOUR_SECRET</code> in OBS (recommended) or{' '}
            <code style={{ color: '#FFE08A' }}>?controlKey=YOUR_SECRET</code> (same as <code style={{ color: '#FFE08A' }}>ELROY_CONTROL_SECRET</code>).
          </div>
        ) : null}
        {overlayAuthStatus === 'rejected' ? (
          <div style={{ color: '#FFB4B4', marginTop: '8px', fontSize: isActive ? '12px' : '14px', lineHeight: 1.45 }}>
            Control key rejected — must match <code style={{ color: '#FFE08A' }}>ELROY_CONTROL_SECRET</code> in Vercel.
            Use the exact same slug as <code style={{ color: '#FFE08A' }}>/control/YOUR_SECRET</code> at{' '}
            <code style={{ color: '#FFE08A' }}>/embed/YOUR_SECRET</code>, or open control in this browser first.
          </div>
        ) : null}
        {overlayAuthStatus === 'ok' ? (
          <div style={{ color: '#8AE68A', marginTop: '6px', fontSize: isActive ? '12px' : '14px' }}>
            Overlay authorized{overlayAuthSource !== 'none' ? ` (${overlayAuthSource})` : ''}
          </div>
        ) : null}
        <div style={{ color: '#B794F6', marginTop: isActive ? '6px' : '8px', fontSize: isActive ? '12px' : '14px' }}>
          Build {diagnostics.build} · {diagnostics.update}
        </div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
        {!isActive ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' }}>
            {botBlockReason ? (
              <div style={{ maxWidth: '520px', textAlign: 'center', color: '#FFB4B4', fontSize: '18px', lineHeight: 1.4 }}>
                {botBlockReason}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const TRIVIA_CATEGORY_LABEL: Record<TriviaCategory, string> = {
  cannabis: '🌿 Cannabis trivia',
  freaky: '🔥 Freaky trivia',
  music90s: '🎵 90s music trivia',
};

const widgetCard: React.CSSProperties = {
  background: 'rgba(12, 6, 24, 0.88)',
  border: '2px solid #9146FF',
  borderRadius: 16,
  padding: '14px 18px',
  color: 'white',
  boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
  maxWidth: 520,
};

function ViewerCard({ card }: { card: Spotlight }) {
  const badgeColors: Record<number, string> = { 1: '#A7F3D0', 3: '#7DD3FC', 5: '#D8B4FE', 7: '#FDA4AF', 10: '#FCD34D' };
  const tier = [10, 7, 5, 3, 1].find(years => (card.loyalty ?? 0) >= years);
  const accent = card.celebration === 'birthday' ? '#F9A8D4' : tier ? badgeColors[tier] : '#FDE68A';
  const details = [
    card.tenure && !card.detail.includes(card.tenure) && card.tenure + ' following',
    card.game, ...(card.titles ?? []),
  ].filter(Boolean);
  return (
    <div style={{ ...widgetCard, maxWidth: 380, borderColor: accent, overflowWrap: 'anywhere',
      background: 'linear-gradient(112deg, rgba(24,14,44,.97), rgba(12,6,24,.94))' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        {card.loyalty && <div style={{ position: 'relative', flex: '0 0 54px', height: 58, color: accent }}>
          <svg viewBox="0 0 54 58" width="54" height="58" aria-hidden="true">
            <path d="M27 2 51 10 49 36Q45 47 27 56Q9 47 5 36L3 10Z" fill={accent} fillOpacity=".13" stroke={accent} strokeWidth="2" />
            <path d="M15 9 11 19 19 16M39 9 43 19 35 16" fill={accent} />
            <text x="27" y="31" textAnchor="middle" fill={accent} fontSize="22" fontWeight="900">{card.loyalty}</text>
            <text x="27" y="42" textAnchor="middle" fill={accent} fontSize="9" fontWeight="800">{card.loyalty === 1 ? 'YEAR' : 'YEARS'}</text>
          </svg>
        </div>}
        <div style={{ minWidth: 0 }}>
          <div style={{ color: accent, fontSize: 14, fontWeight: 800, letterSpacing: 1 }}>
            {card.celebration === 'birthday' ? '🎂 ' : card.celebration ? '🎉 ' : ''}{card.title?.toUpperCase() || 'VIEWER SPOTLIGHT'}
          </div>
          <strong style={{ fontSize: 23 }}>{card.nickname || '@' + card.username}</strong>
          {card.nickname && <span style={{ marginLeft: 8, color: '#D8B4FE', fontSize: 15 }}>@{card.username}</span>}
        </div>
      </div>
      {card.signature && <div style={{ color: accent, fontWeight: 700, marginTop: 6 }}>{card.signature}</div>}
      <div style={{ fontSize: 17, lineHeight: 1.35, marginTop: 5 }}>{card.detail}</div>
      {details.length > 0 && <div style={{ borderTop: '1px solid #ffffff30', paddingTop: 7, marginTop: 8, fontSize: 15,
        color: '#DDD6FE', lineHeight: 1.35 }}>{details.join(' • ')}</div>}
    </div>
  );
}

/** Viewer-facing cards (bottom-left). Hide with ?widgets=off on the OBS source URL. */
function OverlayWidgets({
  spotlight,
  rankCard,
  trivia,
  track,
  tables,
  now,
}: {
  spotlight: Spotlight | null;
  rankCard: RankCard | null;
  trivia: { category: TriviaCategory; question: string; points: number; endsAt: number; winner?: string; answer?: string; hint?: string } | null;
  track: TrackCard | null;
  tables: { blackjack: boolean; roulette: boolean; pick3: boolean; pick4: boolean };
  now: number;
}) {
  const openTables = [
    tables.blackjack ? '🃏 Blackjack — !bj' : '',
    tables.roulette ? '🎡 Roulette — !rbet' : '',
    tables.pick3 ? '🎲 Pick 3 — !p3bet' : '',
    tables.pick4 ? '🎲 Pick 4 — !p4bet' : '',
  ].filter(Boolean);
  const secondsLeft = trivia ? Math.max(0, Math.ceil((trivia.endsAt - now) / 1000)) : 0;
  const clock = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`;

  if (!spotlight && !rankCard && !trivia && !track && !openTables.length) return null;

  return (
    <>
    {track ? (
      <div style={{ position: 'fixed', left: 32, top: 24, zIndex: 900, maxWidth: 520 }}>
        <div style={{ ...widgetCard, padding: '10px 16px', display: 'flex', gap: 10, alignItems: 'center' }}>
          <span style={{ fontSize: 22 }}>🎶</span>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>{track.name}</div>
            <div style={{ fontSize: 15, color: 'rgba(255,255,255,0.7)' }}>{track.artists}</div>
            {track.requestedBy ? (
              <div style={{ fontSize: 14, color: '#C4B5FD', marginTop: 2 }}>requested by @{track.requestedBy.replace(/^@/, '')}{track.dedication && ' · for @' + track.dedication}</div>
            ) : null}
            <div style={{ fontSize: 14, color: track.availability === 'open' ? '#86EFAC' : '#CBD5E1', marginTop: 3 }}>
              {track.repeatPending && track.availability !== 'off' ? 'Requests waiting for Spotify repeat to turn off' : requestLabels[track.availability]}{track.playlistNext && track.availability !== 'off' && !track.repeatPending ? ' · Playlist next' : ''}{track.theme && track.availability === 'open' ? ' · ' + track.theme.toUpperCase() : ''}
            </div>
            {track.requestedBy && track.grace && !track.protectedTrack && track.availability !== 'off' ? <div style={{ color: '#FDE68A', fontSize: 14 }}>Request voting opens at 0:30 · !save to bookmark</div> : null}
            {track.spotifyNext && <div style={{ fontSize: 14 }}>Spotify next · {track.spotifyNext}</div>}
            {track.preview?.length ? <div style={{ fontSize: 14, color: '#C4B5FD', overflowWrap: 'anywhere' }}>Requests · {track.preview.join(' / ')}</div> : null}
            {track.requestedBy && track.votes ? (
              <div style={{ fontSize: 14, color: '#FDE68A', marginTop: 4 }}>
                !sucks {track.votes.skip} · !keep {track.votes.keep} · Skip needs 3+ votes &amp; ⅔ support
              </div>
            ) : null}
            {track.protectedTrack ? <div style={{ color: '#FDE68A', fontSize: 14 }}>🛡️ Skip voting paused for this song</div> : null}
          </div>
        </div>
      </div>
    ) : null}
    {spotlight || rankCard || trivia || openTables.length ? (
    <div style={{ position: 'fixed', left: 32, bottom: 32, display: 'flex', flexDirection: 'column', gap: 12, zIndex: 900 }}>
      {trivia ? (
        <div style={widgetCard}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 16, color: '#C4B5FD', fontWeight: 700 }}>
            <span>{TRIVIA_CATEGORY_LABEL[trivia.category] ?? 'Trivia'} · {trivia.points} pt{trivia.points === 1 ? '' : 's'}</span>
            {trivia.winner ? null : <span style={{ fontVariantNumeric: 'tabular-nums', color: secondsLeft <= 60 ? '#FCA5A5' : '#FDE68A' }}>{clock}</span>}
          </div>
          <div style={{ fontSize: 24, lineHeight: 1.3, marginTop: 6, fontWeight: 600, overflowWrap: 'anywhere' }}>{trivia.question}</div>
          {trivia.hint && !trivia.winner ? <div style={{ fontSize: 17, color: '#FDE68A', marginTop: 8 }}>{trivia.hint}</div> : null}
          <div style={{ fontSize: 16, marginTop: 8, color: trivia.winner ? '#86EFAC' : 'rgba(255,255,255,0.7)' }}>
            {trivia.winner
              ? `🎉 ${trivia.winner} got it — ${trivia.answer}`
              : <>Type <strong style={{ color: '#86EFAC' }}>!answer your guess</strong> in chat · First correct wins</>}
          </div>
        </div>
      ) : null}
      {spotlight && !trivia ? <ViewerCard card={spotlight} /> : null}
      {rankCard?.emotes && !spotlight && !trivia ? (
        <div style={{ ...widgetCard, width: 325 }}>
          <div style={{ color: '#C4B5FD', fontSize: 14, fontWeight: 700 }}>POPULAR EMOTES · !emotes</div>
          <strong style={{ fontSize: 18 }}>{rankCard.title} · {rankCard.emotes.total}</strong>
          {rankCard.emotes.top.map(e => (
            <div key={e.id} style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 7, fontSize: 18 }}>
              <img width="28" height="28" alt="" src={'https://static-cdn.jtvnw.net/emoticons/v2/' + e.id + '/default/dark/1.0'} />
              <span style={{ overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{e.name}</span>
              <b style={{ marginLeft: 'auto', color: '#FDE68A' }}>×{e.count}</b>
            </div>
          ))}
        </div>
      ) : rankCard?.goal && !spotlight && !trivia ? (
        <div style={{ ...widgetCard, maxWidth: 365 }}>
          <strong style={{ color: '#C4B5FD', fontSize: 16 }}>CREW GOAL · !elroygoal</strong>
          <div style={{ marginTop: 6, fontSize: 18, lineHeight: 1.35 }}>{rankCard.goal}</div>
          {rankCard.mvpLead && <div style={{ marginTop: 8, color: '#FDE68A', fontSize: 16, overflowWrap: 'anywhere' }}>
            {rankCard.mvpLead} · !respect @viewer
          </div>}
        </div>
      ) : rankCard && !spotlight && !trivia ? (
        <div style={{ ...widgetCard, minWidth: 250 }}>
          <div style={{ color: '#C4B5FD', fontSize: 14 }}>ALL TIME · !elroyranks</div>
          <strong style={{ fontSize: 21 }}>{rankCard.title}</strong>
          <ol style={{ margin: '6px 0 0', paddingLeft: 24 }}>
            {rankCard.rows.map(row => <li key={row.username}>{row.username} <b style={{ float: 'right', marginLeft: 16 }}>{row.score}</b></li>)}
          </ol>
        </div>
      ) : null}
      {openTables.length ? (
        <div style={{ ...widgetCard, padding: '10px 16px', fontSize: 18, fontWeight: 600 }}>
          {openTables.map((line) => <div key={line}>{line}</div>)}
        </div>
      ) : null}
    </div>
    ) : null}
    </>
  );
}

export function BongOverlay({ initialControlSecret }: { initialControlSecret?: string } = {}) {
  return (
    <Suspense fallback={null}>
      <BongContent initialControlSecret={initialControlSecret} />
    </Suspense>
  );
}

export default function HomeOverlay() {
  return <BongOverlay />;
}
