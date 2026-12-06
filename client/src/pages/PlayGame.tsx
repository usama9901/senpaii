import { useState, useEffect, CSSProperties, useRef } from "react";
import { useParams, useLocation, useNavigate, Link } from "react-router-dom";
import api from "../api/axios";
import { socket } from "../socket";
import SessionBrand from "../components/SessionBrand";
import RichText from "../components/RichText";
import { lazy, Suspense } from "react";
const ThemeToggleButton = lazy(() => import("../components/ThemeToggleButton"));

interface Question {
  questionId: string;
  text: string;
  timeLimit: number;
  questionNumber: number;
  totalQuestions: number;
  // colorIndex: this option's position in the CANONICAL (unshuffled) order —
  // used for tile color so it never changes even when Shuffle Position
  // reorders the array. Falls back to array index if ever absent.
  options: { id: string; text: string; colorIndex?: number }[];
  showAnswers: boolean;
}

interface MyEntry {
  participantId: string;
  displayName: string;
  score: number;
  rank: number;
  aheadName: string | null;
  isFinalQuestion?: boolean; // only set on a reconnect catch-up, see socket/index.ts
}

interface Intro {
  questionNumber: number;
  totalQuestions: number;
  text: string;
  showAnswers: boolean;
  introSeconds: number; // sent by the server (socket/index.ts's question:intro payload), same duration HostLobby's own intro bar uses
}

interface AnswerProgress {
  answered: number;
  total: number;
}

type WaitingGameKey = "tap" | "rps" | "slide" | "memory" | "tictactoe";
const WAITING_GAME_LABELS: Record<WaitingGameKey, string> = {
  tap: "Quick Tap",
  rps: "Rock Paper Scissors",
  slide: "Slide Puzzle",
  memory: "Memory Match",
  tictactoe: "Tic-Tac-Toe",
};

// Full reaction set, organized into tabs exactly matching the reference —
// shown only on the joining (WAITING) screen, never during gameplay, and
// only while the host's "Enable emoji reactions" setting is on. Purely a
// live pop-up on the host's screen (see socket/index.ts's "student:reaction"
// handler) — nothing here is stored anywhere or tied to scoring. The
// server-side whitelist mirrors this exact list.
const EMOJI_CATEGORIES: Record<string, string[]> = {
  Faces: ["😀", "😂", "😅", "😍", "🥳", "😮", "😢", "😡", "😴", "🤔", "😎", "🥺", "😬", "🙃", "🤯", "🤩"],
  Hands: ["👍", "👎", "👏", "🙌", "✋", "🤝", "🤞", "💪", "🙏", "👋", "✌️", "🤘", "🤲"],
  Hearts: ["❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "💔", "💕", "💟", "💖","❣️"],
  Other: ["🔥", "🎉", "⭐", "💡", "🏆", "⏰", "❓", "❗", "✅", "❌", "🕋",  "✨", "💥","💭", "⛅", "⌛"],
};
const EMOJI_CATEGORY_KEYS = Object.keys(EMOJI_CATEGORIES);

// Feature-detected once, at module load — false on iOS Safari (which has no
// Fullscreen API for ordinary page content), so the prompt/button simply
// never renders there, with no explicit iOS sniffing needed.
const SUPPORTS_FULLSCREEN =
  typeof document !== "undefined" && typeof document.documentElement?.requestFullscreen === "function";

type Phase = "loading" | "waiting" | "countdown" | "intro" | "question" | "answered" | "leaderboard" | "ended" | "removed";

const optionColors = ["bg-red-600", "bg-blue-600", "bg-yellow-500", "bg-green-600"];

// Desktop zoom (question/answered phases only — mobile is untouched; the scale
// is applied via a Tailwind class scoped to the md: breakpoint, see the JSX
// below, so it has no effect at all below that width). DESKTOP_DEFAULT_ZOOM is
// already larger than mobile's natural 1x; ZOOM_IN_TARGET is the button's
// jump-to preset. The mouse wheel instead adjusts continuously in small steps.
const DESKTOP_DEFAULT_ZOOM = 1.15;
const ZOOM_IN_TARGET = 1.35;
const ZOOM_TOGGLE_THRESHOLD = (DESKTOP_DEFAULT_ZOOM + ZOOM_IN_TARGET) / 2;

interface RoomState {
  participantId: string;
  displayName: string;
  gamePin: string;
}

const ROOM_KEY = "playGameRoom";

// Streak history is kept separately from ROOM_KEY, scoped by participantId
// (not by game), so it survives a refresh at any point in the game and is
// cleared only where ROOM_KEY itself already gets cleared below.
const streakStorageKey = (participantId: string) => `playGameStreak:${participantId}`;

function loadStreakHistory(participantId: string | undefined): { questionId: string; isCorrect: boolean }[] {
  if (!participantId) return [];
  try {
    const raw = sessionStorage.getItem(streakStorageKey(participantId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    // ignore
  }
  return [];
}

// Tab-switch count and the permanent game-wide disqualification it can
// trigger — both persisted so a refresh can't be used to reset either one.
const tabSwitchStorageKey = (participantId: string) => `playGameTabSwitch:${participantId}`;
const gameDisqualifiedStorageKey = (participantId: string) => `playGameDisqualified:${participantId}`;

function loadTabSwitchCount(participantId: string | undefined): number {
  if (!participantId) return 0;
  try {
    const raw = sessionStorage.getItem(tabSwitchStorageKey(participantId));
    if (raw) return Number(raw) || 0;
  } catch (err) {
    // ignore
  }
  return 0;
}

function loadGameDisqualified(participantId: string | undefined): boolean {
  if (!participantId) return false;
  try {
    return sessionStorage.getItem(gameDisqualifiedStorageKey(participantId)) === "1";
  } catch (err) {
    return false;
  }
}

// Same pattern as the QOD student pages: navigate() state only survives while this
// tab stays on the page, so a refresh falls back to whatever was last saved here. A
// fully closed tab (sessionStorage gone too) still works via the server's deviceId
// match — the student just re-enters the PIN and gets their same seat back.
function loadRoomState(fromState: unknown): RoomState | null {
  const s = fromState as RoomState | null;
  if (s && s.participantId && s.displayName && s.gamePin) return s;
  try {
    const raw = sessionStorage.getItem(ROOM_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && saved.participantId && saved.displayName && saved.gamePin) return saved as RoomState;
    }
  } catch (err) {
    // ignore
  }
  return null;
}

export default function PlayGame() {
  const { sessionId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [state] = useState<RoomState | null>(() => loadRoomState(location.state));

  // Starts neutral, not "waiting": on first connect (fresh join or a reconnect
  // after refresh/lock), the correct phase isn't known until the server's
  // catch-up replies — see socket/index.ts's student:join handler, which now
  // always sends an explicit phase event, including "session:waiting" below.
  const [phase, setPhase] = useState<Phase>("loading");
  const [question, setQuestion] = useState<Question | null>(null);
  const [intro, setIntro] = useState<Intro | null>(null);
  const [timeLeft, setTimeLeft] = useState(0);
  // Snapshot of timeLeft at the moment THIS student submitted — the running
  // timer above keeps counting down independently afterward (see the effect
  // below, which now continues through "answered" too, matching the host's
  // own timer), while this frozen value never changes once set. Reset to
  // null on every new question. Note: a cold reconnect mid-"answered" has no
  // way to recover the original submit-time value (the server only knows the
  // CURRENT remaining time at that point), so it's left null in that case.
  const [frozenTimeLeft, setFrozenTimeLeft] = useState<number | null>(null);
  const [lastResult, setLastResult] = useState<{ isCorrect: boolean; pointsAwarded: number; selectedOptionId?: string } | null>(null);
  // Decoupled from `question` on purpose: a cold reconnect landing directly on an
  // already-ended question's leaderboard never receives "question:new" this
  // session, so `question` stays null — this is what the swatch actually maps a
  // color from, kept in sync by every source that carries option data.
  const [recapOptions, setRecapOptions] = useState<{ id: string; text: string; colorIndex?: number }[] | null>(null);
  const [myEntry, setMyEntry] = useState<MyEntry | null>(null);
  // Streak history, keyed by questionId — recomputed as a derived value below
  // rather than a simple incrementing counter, so an "answer:corrected" that
  // flips a past question's correctness (HostLobby's "Mark correct instead")
  // correctly updates the streak too, instead of only ever counting right.
  // Restored from sessionStorage on mount — keyed by participantId, so a
  // refresh mid-game (or right after the game ends, before the host reveals
  // results) recovers the exact same history, and both the trailing
  // "current streak" and the game's "best streak" recompute correctly from
  // it instead of resetting to 0.
  const [answerHistory, setAnswerHistory] = useState<{ questionId: string; isCorrect: boolean }[]>(() =>
    loadStreakHistory(state?.participantId)
  );
  const [revealed, setRevealed] = useState(false);
  const [allowNameEditAtEnd, setAllowNameEditAtEnd] = useState(false);

  // Intro-phase progress bar — mirrors HostLobby's own introBar mechanism
  // exactly, independently rendered but timed from the same server-sent
  // introSeconds, so both screens count down over the same duration.
  const [introBar, setIntroBar] = useState("100%");

  // Live "X / Y answered" count + bar during the "answered" wait — reset to
  // null at the start of every new question so a stale count from the
  // previous question is never shown.
  const [answerProgress, setAnswerProgress] = useState<AnswerProgress | null>(null);

  // Quick Tap Target — a purely local, unsynced, unscored fidget activity shown
  // only while waiting on the "answered" screen. Never sent to the server.
  const [tapCount, setTapCount] = useState(0);
  const [targetPos, setTargetPos] = useState({ x: 50, y: 50 });
  const randomizeTarget = () => setTargetPos({ x: Math.random() * 70 + 15, y: Math.random() * 60 + 20 });

  // Waiting-screen mini-game carousel. The ORDER is randomized independently
  // on EACH student's own device, AND re-randomized on every new question —
  // never coordinated with the server or with other students, so two
  // students in the same session (and the same student across questions)
  // will see a freshly shuffled order each time. Generated by
  // reshuffleWaitingGames below, called from the same per-question reset
  // effect that already resets tapCount/activeGameIndex/gameRound.
  const [waitingGameOrder, setWaitingGameOrder] = useState<WaitingGameKey[]>([
    "tap",
    "rps",
    "slide",
    "memory",
    "tictactoe",
  ]);  const [activeGameIndex, setActiveGameIndex] = useState(0);
  // Remounts each game fresh (via its React key, see the JSX below) whenever
  // a student lands back on "answered" — otherwise a half-finished Slide
  // Puzzle or Memory Match from a previous question would carry over.
  const [gameRound, setGameRound] = useState(0);

  // Desktop zoom — a continuous scale applied only at md+ (see the wrapper's
  // md:-scoped transform class in the JSX below), via either the fixed button
  // (jumps between the default and a zoomed-in preset) or the mouse wheel
  // (small continuous steps, clamped).
  const [zoomScale, setZoomScale] = useState(DESKTOP_DEFAULT_ZOOM);

  // Emoji reaction picker — joining (WAITING) screen ONLY: sending reactions
  // during gameplay would distract from reading questions/options, so this
  // is never rendered outside the "waiting" phase JSX below. allowReactions
  // mirrors the host's own toggle (see the settings:update listener below);
  // reactionCooldown is a short client-side guard only, against accidental
  // repeat taps.
  const [showReactions, setShowReactions] = useState(false);
  const [reactionCooldown, setReactionCooldown] = useState(false);
  const [activeEmojiCategory, setActiveEmojiCategory] = useState(EMOJI_CATEGORY_KEYS[0]);
  const [allowReactions, setAllowReactions] = useState(true);
  // Reactions sent by ANY student, shown as transient toasts on this
  // student's own screen too — same ephemeral pattern as HostLobby's toasts.
  const [liveReactions, setLiveReactions] = useState<{ id: string; displayName: string; emoji: string; x: number }[]>([]);
  // Click-outside-to-close for the reaction panel — the panel itself now stays
  // open after picking an emoji (so a student can send several in a row), so
  // this is the only remaining way to dismiss it besides the icon toggle.
  const reactionPanelRef = useRef<HTMLDivElement>(null);
  const reactionButtonRef = useRef<HTMLButtonElement>(null);

  // ---------- Anti-cheat: tab-switch limit (all platforms) ----------
  // Restored from sessionStorage on mount, same pattern as the streak
  // history above — both persist for the WHOLE game (never reset per
  // question), so a refresh can't be used to reset the count or undo a
  // disqualification already triggered.
  const [tabSwitchLimit, setTabSwitchLimit] = useState(3); // from settings:update, see below
  const [tabSwitchCount, setTabSwitchCount] = useState(() => loadTabSwitchCount(state?.participantId));
  const [gameDisqualified, setGameDisqualified] = useState(() => loadGameDisqualified(state?.participantId));
  const [showTabSwitchWarning, setShowTabSwitchWarning] = useState(false);
  const warningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [countdownNumber, setCountdownNumber] = useState(5);

  // ---------- Anti-cheat: full-screen / split-screen (desktop, non-iOS) ----------
  // Disqualifies only the CURRENT question (reset to null at the start of
  // every new question) — distinct from gameDisqualified above, which is
  // permanent for the rest of the game.
  const [questionDisqualifyReason, setQuestionDisqualifyReason] = useState<"fullscreen" | null>(null);
  // Based on the device's screen size, not the current window size — so
  // resizing/split-screening a desktop browser window never reclassifies it
  // as mobile (the previous matchMedia(min-width) approach did exactly that).
  const [isDesktopViewport] = useState(() => typeof window !== "undefined" && window.screen.width >= 768);
  const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);
  const [showFullscreenPrompt, setShowFullscreenPrompt] = useState(false);
  // Ensures the forced, full-takeover prompt is only ever auto-shown once —
  // on the first question — per the requirement. Recovering after an actual
  // exit reuses showFullscreenPrompt itself (see the fullscreenchange effect
  // below), which is a reactive response to a real event, not a repeated nag.
  const hasShownFullscreenPromptRef = useRef(false);
  const wasFullscreenRef = useRef(isFullscreen);

  // Lets the student fix their name before the host starts the game.
  const [displayName, setDisplayName] = useState(state?.displayName || "");
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(state?.displayName || "");
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState("");

  // Set when the host opens feedback for this game (it uses the game's own PIN).
  const [feedbackPin, setFeedbackPin] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState("");
  const [joiningFeedback, setJoiningFeedback] = useState(false);

  useEffect(() => {
    if (!state) return;
    try {
      sessionStorage.setItem(ROOM_KEY, JSON.stringify(state));
    } catch (err) {
      // ignore
    }
  }, [state]);

  useEffect(() => {
    // "ended" is intentionally NOT cleared here anymore — a refresh or a
    // backgrounded-tab reload right after the game finishes needs this same
    // room info to reconnect as the same participant and catch up (see the
    // server's student:join handler). Only being removed, or explicitly
    // clicking "Join another session" below, clears it.
    if (phase === "removed") {
      try {
        sessionStorage.removeItem(ROOM_KEY);
        if (state) {
          sessionStorage.removeItem(streakStorageKey(state.participantId));
          sessionStorage.removeItem(tabSwitchStorageKey(state.participantId));
          sessionStorage.removeItem(gameDisqualifiedStorageKey(state.participantId));
        }
      } catch (err) {
        // ignore
      }
    }
  }, [phase, state]);

  useEffect(() => {
    if (!state) return;

    socket.connect();
    // Tells the server who this student is, so it can send them their own rank.
    socket.on("connect", () =>
      socket.emit("student:join", { gamePin: state.gamePin, participantId: state.participantId })
    );

    // The question is being shown alone on the host screen.
    socket.on("session:waiting", () => {
      setPhase("waiting");
    });

    socket.on("question:intro", (data: Intro) => {
      setIntro(data);
      setLastResult(null);
      setAnswerProgress(null); // a new question — any previous count no longer applies
      setQuestionDisqualifyReason(null); // fullscreen/split-screen disqualification is per-question only
      setIntroBar("100%");
      setPhase("intro");
      setTimeout(() => setIntroBar("0%"), 50); // starts the shrinking bar, same mechanism as HostLobby's own
    });

    socket.on(
      "question:new",
      (q: Question & { alreadyAnswered?: boolean; result?: { isCorrect: boolean; pointsAwarded: number; selectedOptionId?: string } }) => {
        setQuestion(q);
        setRecapOptions(q.options);
        setTimeLeft(q.timeLimit);
        setFrozenTimeLeft(null); // fresh question (or a reconnect) — no submit-time snapshot yet
        setAnswerProgress(null); // fresh question — clear any stale count from before
        setQuestionDisqualifyReason(null); // fullscreen/split-screen disqualification is per-question only
        if (q.alreadyAnswered && q.result) {
          // Reconnect only: already submitted before refreshing — go straight to
          // the post-submit screen, no flash of live tiles first.
          setLastResult(q.result);
          setPhase("answered");
        } else {
          setLastResult(null);
          setPhase("question");
        }
      }
    );

    socket.on("answer:result", (result: { isCorrect: boolean; pointsAwarded: number; selectedOptionId?: string }) => {
      setLastResult(result);
    });

    // The host corrected a mis-marked answer (HostLobby's "Mark correct instead")
    // while this student was on the leaderboard for that same question — updates
    // their Correct/Wrong label and points immediately, no refresh needed. Score/
    // rank themselves arrive separately via the usual "leaderboard:me" broadcast
    // the server already sends after every correction.
    socket.on("answer:corrected", (result: { isCorrect: boolean; pointsAwarded: number; selectedOptionId?: string }) => {
      setLastResult(result);
    });

    // Live "X / Y answered" count while this student waits on the "answered"
    // screen — the same event HostLobby has always received, now also sent to
    // the student room (see socket/index.ts's handleAnswerSubmission).
    socket.on("answer:count", (progress: AnswerProgress) => {
      setAnswerProgress(progress);
    });


    // Only this student's own score and rank — never anyone else's.
    // No separate "revealed" step: the correct/wrong result from answer:result
    // (already in state) is shown together with the total score, below, once
    // leaderboard:me arrives — avoids a one-screen flash before the other.
    // The final question now shows this same screen too (correct/wrong, current
    // score, total score) — only its RANK stays hidden, reserved for the host's
    // Continue-triggered reveal on the Game Over screen (see the JSX below and
    // "game:reveal" further down). The transition to "ended" itself still happens
    // via the existing "game:ended" listener, once the host clicks Final List.
    socket.on(
      "leaderboard:me",
      (entry: MyEntry & { questionOptions?: { id: string; text: string; colorIndex?: number }[] }) => {
        setMyEntry(entry);
        // Sent only on a cold reconnect landing directly on the leaderboard —
        // without this, the swatch has no option list to map a color from.
        if (entry.questionOptions) setRecapOptions(entry.questionOptions);
        // Guarded: during a reconnect catch-up this can arrive after the game has
        // already ended, carrying the student's final score/rank — it must update
        // myEntry without knocking phase back from "ended" to the ordinary
        // per-question "leaderboard" screen.
        setPhase((prev) => (prev === "ended" ? prev : "leaderboard"));
      }
    );

    socket.on("game:ended", () => {
      setPhase("ended");
    });

    // The host clicked Continue on their final podium screen — now it's safe to
    // show this student their actual name/rank/score, not just "Game Over!".
    socket.on("game:reveal", ({ allowNameEdit }: { allowNameEdit: boolean }) => {
      setAllowNameEditAtEnd(allowNameEdit);
      setRevealed(true);
    });

    // The host can flip toggles even mid-session — keeps both the Edit button
    // (Game Over reveal) and emoji-reaction availability in sync live, same
    // as Regular QOD / Live QOD's settings broadcasts. Also arrives once
    // immediately on join/reconnect (see socket/index.ts's student:join),
    // which is how allowReactions is known correctly from the very start of
    // the joining screen, before any toggle has actually changed.
    socket.on("settings:update", (s: { allowNameEdit: boolean; allowReactions?: boolean; tabSwitchLimit?: number }) => {
      setAllowNameEditAtEnd(s.allowNameEdit);
      if (typeof s.allowReactions === "boolean") setAllowReactions(s.allowReactions);
      if (typeof s.tabSwitchLimit === "number") setTabSwitchLimit(s.tabSwitchLimit);
    });

    socket.on("game:countdown-start", () => setPhase("countdown"));

    socket.on("tab-switch:reset", () => {
      setTabSwitchCount(0);
      setGameDisqualified(false);
    });

    // Any student's reaction — shown on THIS student's own screen too, not
    // just the host's. Only ever fires while reactions are actually allowed
    // to be sent (waiting screen or an idle leaderboard — see
    // socket/index.ts's own phase check), so no extra phase guard is needed
    // here.
    socket.on("reaction:new", (r: { id: string; displayName: string; emoji: string }) => {
      // Pushed much closer to the true LEFT (6-14%) / RIGHT (86-94%) edge —
      // safe to do now that the render below centers each reaction ON its x%
      // point for the whole animation (see the updated keyframes), rather
      // than anchoring by its left edge, which is what previously made
      // pushing further out risk clipping off-screen.
      const x = Math.random() < 0.5 ? Math.random() * 8 + 6 : Math.random() * 8 + 86;
      const withPos = { ...r, x };
      setLiveReactions((prev) => [...prev, withPos]);
      setTimeout(() => {
        setLiveReactions((prev) => prev.filter((x) => x.id !== r.id));
      }, 5000);
    });

    // The host removed this student from the game.
    socket.on("participant-removed", ({ participantId }: { participantId: string }) => {
      if (participantId === state.participantId) setPhase("removed");
    });

    // The host opened feedback for this game.
    socket.on("feedback:open", ({ pin }: { pin: string }) => {
      setFeedbackPin(pin);
    });

    socket.on("error-message", (msg: string) => {
      alert(msg);
    });

    return () => {
      socket.off("connect");
      socket.off("question:intro");
      socket.off("session:waiting");
      socket.off("question:new");
      socket.off("answer:result");
      socket.off("answer:corrected");
      socket.off("answer:count");
      socket.off("question:ended");
      socket.off("leaderboard:me");
      // socket.off("game:ended");
      socket.off("game:reveal");
      socket.off("settings:update");
      socket.off("game:countdown-start");
      socket.off("tab-switch:reset");
      socket.off("reaction:new");
      socket.off("participant-removed");
      socket.off("feedback:open");
      socket.off("error-message");
      socket.disconnect();
    };
  }, [state]);

  // Keeps counting down through BOTH "question" and "answered" — mirrors the
  // host's own timer, which never stops just because one student submitted.
  // Only stops once it reaches 0, or the phase moves past both of these.
  useEffect(() => {
    if ((phase !== "question" && phase !== "answered") || timeLeft <= 0) return;
    const interval = setInterval(() => setTimeLeft((t) => Math.max(0, t - 1)), 1000);
    return () => clearInterval(interval);
  }, [phase, timeLeft]);

  // Records (or updates) this question's result in the streak history once
  // its outcome is known — on reaching "leaderboard" normally, and again if
  // a later correction changes lastResult for the same question while still
  // on that same leaderboard screen.
  useEffect(() => {
    if (phase !== "leaderboard") return;
    const qid = question?.questionId;
    if (!qid) return;
    const isCorrect = !!lastResult?.isCorrect;
    setAnswerHistory((prev) => {
      const idx = prev.findIndex((h) => h.questionId === qid);
      if (idx === -1) return [...prev, { questionId: qid, isCorrect }];
      if (prev[idx].isCorrect === isCorrect) return prev;
      const next = [...prev];
      next[idx] = { questionId: qid, isCorrect };
      return next;
    });
  }, [phase, lastResult, question]);

  // Persists on every change — mid-game and right after "ended" alike — so a
  // refresh at any point restores the same history rather than losing it.
  useEffect(() => {
    if (!state) return;
    try {
      sessionStorage.setItem(streakStorageKey(state.participantId), JSON.stringify(answerHistory));
    } catch (err) {
      // ignore
    }
  }, [answerHistory, state]);

  useEffect(() => {
    if (!state) return;
    try {
      sessionStorage.setItem(tabSwitchStorageKey(state.participantId), String(tabSwitchCount));
    } catch (err) {
      // ignore
    }
  }, [tabSwitchCount, state]);

  useEffect(() => {
    if (!state) return;
    try {
      sessionStorage.setItem(gameDisqualifiedStorageKey(state.participantId), gameDisqualified ? "1" : "0");
    } catch (err) {
      // ignore
    }
  }, [gameDisqualified, state]);

  useEffect(() => {
    if (phase !== "countdown") return;
    setCountdownNumber(5);
    const interval = setInterval(() => setCountdownNumber((n) => Math.max(0, n - 1)), 1000);
    return () => clearInterval(interval);
  }, [phase]);

  // Current streak: trailing consecutive correct answers, most recent first.
  // Best streak: the longest such run anywhere in this game so far.
  const currentStreak = (() => {
    let s = 0;
    for (let i = answerHistory.length - 1; i >= 0; i--) {
      if (answerHistory[i].isCorrect) s++;
      else break;
    }
    return s;
  })();
  const bestStreak = (() => {
    let best = 0;
    let cur = 0;
    for (const h of answerHistory) {
      if (h.isCorrect) {
        cur++;
        best = Math.max(best, cur);
      } else {
        cur = 0;
      }
    }
    return best;
  })();

  // A fresh, freshly-shuffled set of waiting-screen games every time the
  // student lands on "waiting" (joined, game not started yet) or back on
  // "answered" for a NEW question — whether from a fresh submit or a
  // reconnect's alreadyAnswered catch-up. Re-randomized every time (not once
  // per student), and nudged so the leading game isn't the same one that led
  // last time.
  useEffect(() => {
    if (phase === "answered" || phase === "waiting") {
      setTapCount(0);
      randomizeTarget();
      setActiveGameIndex(0);
      setGameRound((r) => r + 1);
      setWaitingGameOrder((prevOrder) => {
        const keys: WaitingGameKey[] = ["tap", "rps", "slide", "memory", "tictactoe"];
        let shuffled = keys;
        do {
          shuffled = [...keys];
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
        } while (prevOrder.length > 0 && shuffled[0] === prevOrder[0]);
        return shuffled;
      });
    }
  }, [phase]);

  const goToGame = (delta: 1 | -1) => {
    setActiveGameIndex((i) => (i + delta + waitingGameOrder.length) % waitingGameOrder.length);
  };

  // ---------- Tab-switch detection (all platforms) ----------
  // Page Visibility API, not window.blur — blur can fire for things that
  // aren't a deliberate tab-switch (some permission prompts/OS overlays),
  // while an ordinary notification banner does NOT change visibilityState on
  // any major browser/OS, so keying off visibility alone already satisfies
  // the "don't penalize notifications" requirement with no extra filtering.
  // A 500ms "stayed hidden" debounce absorbs quick flickers. Active across
  // every real gameplay phase, not just "question" — a switch during
  // intro/leaderboard still counts.
  useEffect(() => {
    const isGameplayPhase = phase === "intro" || phase === "question" || phase === "answered" || phase === "leaderboard";
    if (!isGameplayPhase || gameDisqualified) return;

    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
    const handleVisibility = () => {
      if (document.hidden) {
        hiddenTimer = setTimeout(() => {
          setShowTabSwitchWarning(true);
          if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
          warningTimerRef.current = setTimeout(() => setShowTabSwitchWarning(false), 3000);
          setTabSwitchCount((c) => {
            const next = c + 1;
            if (next >= tabSwitchLimit) setGameDisqualified(true);
            return next;
          });
        }, 500);
      } else if (hiddenTimer) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      if (hiddenTimer) clearTimeout(hiddenTimer);
    };
  }, [phase, gameDisqualified, tabSwitchLimit]);

  // Shown once — during "countdown" (before intro). A reconnect that lands
  // directly on "question" without ever seeing a countdown still gets it once.
  useEffect(() => {
    if (phase !== "countdown" && phase !== "question") return;
    if (!SUPPORTS_FULLSCREEN || !isDesktopViewport) return;
    if (hasShownFullscreenPromptRef.current) return;
    hasShownFullscreenPromptRef.current = true;
    if (!document.fullscreenElement) setShowFullscreenPrompt(true);
  }, [phase, isDesktopViewport]);

  // Esc-key exits are unavoidable at the browser level and are caught here
  // like any other exit — this is the one listener that actually enforces
  // the rule. Only disqualifies the CURRENT question (phase === "question");
  // an already-submitted answer ("answered") or the leaderboard is untouched.
  useEffect(() => {
    if (!SUPPORTS_FULLSCREEN) return;
    const handleFsChange = () => {
      const now = !!document.fullscreenElement;
      setIsFullscreen(now);
      if (wasFullscreenRef.current && !now) {
        if (phase === "question") setQuestionDisqualifyReason("fullscreen");
        setShowFullscreenPrompt(true); // offers recovery for future questions
      }
      wasFullscreenRef.current = now;
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    return () => document.removeEventListener("fullscreenchange", handleFsChange);
  }, [phase]);

  // ---------- Split-screen (desktop) ----------
  // Treated as equivalent to a full-screen exit, not a separate counter —
  // only checked while the browser still reports being in full-screen, since
  // a genuine exit is already caught by the listener above.
  useEffect(() => {
    if (!SUPPORTS_FULLSCREEN || !isDesktopViewport) return;
    const handleResize = () => {
      if (!document.fullscreenElement) return;
      const widthRatio = window.innerWidth / window.screen.width;
      const heightRatio = window.innerHeight / window.screen.height;
      if (widthRatio < 0.8 || heightRatio < 0.8) {
        if (phase === "question") setQuestionDisqualifyReason("fullscreen");
        setShowFullscreenPrompt(true);
      }
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [isDesktopViewport, phase]);

  useEffect(() => {
    if (!showReactions) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (reactionPanelRef.current?.contains(target) || reactionButtonRef.current?.contains(target)) return;
      setShowReactions(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showReactions]);

  // Reactions are only sendable on "waiting" and "leaderboard" — closes the
  // panel automatically the moment the phase moves on to intro/question/
  // answered, rather than leaving it silently open behind a now-hidden button.
  useEffect(() => {
    if (phase !== "waiting" && phase !== "leaderboard") setShowReactions(false);
  }, [phase]);

  const handleZoomButtonClick = () => {
    setZoomScale((prev) => (prev >= ZOOM_TOGGLE_THRESHOLD ? DESKTOP_DEFAULT_ZOOM : ZOOM_IN_TARGET));
  };

  // Full-screen can only ever be requested from a direct, synchronous user
  // gesture (a click) — this is a hard browser security restriction, which
  // is exactly why this has to be a button the student taps, not something
  // triggered remotely when the host clicks Start.
  const handleEnterFullscreen = async () => {
    if (!SUPPORTS_FULLSCREEN) return;
    try {
      await document.documentElement.requestFullscreen();
      setShowFullscreenPrompt(false);
    } catch (err) {
      // leave the prompt open so they can retry
    }
  };

  useEffect(() => {
    if (!showFullscreenPrompt) return;
    const handleEnterKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") handleEnterFullscreen();
    };
    window.addEventListener("keydown", handleEnterKey);
    return () => window.removeEventListener("keydown", handleEnterKey);
  }, [showFullscreenPrompt]);

  // Copy/paste + shortcut blocking — question/answered phases only, all
  // platforms. Silent block only, no penalty tied to this.
  useEffect(() => {
    if (phase !== "question" && phase !== "answered") return;
    const blockContextMenu = (e: MouseEvent) => e.preventDefault();
    const blockClipboard = (e: ClipboardEvent) => e.preventDefault();
    const blockShortcuts = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && ["c", "v", "x", "a", "p", "s", "u"].includes(e.key.toLowerCase())) {
        e.preventDefault();
      }
    };
    document.addEventListener("contextmenu", blockContextMenu);
    document.addEventListener("copy", blockClipboard);
    document.addEventListener("cut", blockClipboard);
    document.addEventListener("paste", blockClipboard);
    document.addEventListener("keydown", blockShortcuts);
    return () => {
      document.removeEventListener("contextmenu", blockContextMenu);
      document.removeEventListener("copy", blockClipboard);
      document.removeEventListener("cut", blockClipboard);
      document.removeEventListener("paste", blockClipboard);
      document.removeEventListener("keydown", blockShortcuts);
    };
  }, [phase]);

  if (!state) {
    return (
      <div className="min-h-screen bg-brand-bg text-brand-text flex flex-col items-center justify-center gap-4">
        <p>Session expired or page was refreshed.</p>
        <Link to="/join" className="text-brand-accent font-medium hover:underline">
          Rejoin the game
        </Link>
      </div>
    );
  }

    // Sends a quick emoji reaction to the host's screen. Only ever called
    // from a button that's itself rendered solely within the "waiting" phase
    // JSX below — joining screen only. Fire-and-forget, not persisted
    // anywhere, unrelated to scoring. The short cooldown is a client-side-
    // only guard against accidental repeat taps. (Moved below the `if
    // (!state)` guard above so `state` is correctly narrowed to non-null here.)
    // Panel now stays open after sending — a student can pick several emojis
    // in a row without reopening it. Closed only via the icon toggle or a
    // click outside the panel (see the click-outside effect above).
    const handleSendReaction = (emoji: string) => {
      if (reactionCooldown) return;
      socket.emit("student:reaction", { gamePin: state.gamePin, displayName, emoji });
      setReactionCooldown(true);
      setTimeout(() => setReactionCooldown(false), 1000);
    };

    const handleSaveName = async () => {
    const name = nameDraft.trim();
    if (name.length < 2) {
      setNameError("Name must be at least 2 characters");
      return;
    }
    setNameError("");
    setSavingName(true);
    try {
      await api.put(`/sessions/${sessionId}/participants/${state.participantId}`, { displayName: name });
      setDisplayName(name);
      setEditingName(false);
    } catch (err: any) {
      setNameError(err.response?.data?.message || "Could not update your name");
    } finally {
      setSavingName(false);
    }
  };

  const handleAnswer = (optionId: string) => {
    if (!question || phase !== "question") return;
    if (gameDisqualified || questionDisqualifyReason) return; // tiles are already disabled/hidden for these, this is the server-call guard
    socket.emit("student:submit-answer", {
      sessionId,
      participantId: state.participantId,
      questionId: question.questionId,
      selectedOptionId: optionId,
    });
    setFrozenTimeLeft(timeLeft); // snapshot only — the running timer above keeps going on its own
    setPhase("answered");
  };

  // Joins the feedback session (same PIN as the game) and opens the anonymous feedback box.
  const handleGiveFeedback = async () => {
    if (!feedbackPin) return;
    setFeedbackError("");
    setJoiningFeedback(true);
    try {
      const res = await api.post("/sessions/feedback/live/join", { pin: feedbackPin });
      const room = res.data.data; // { pin, name, token }

      try {
        sessionStorage.setItem("liveFeedbackRoom", JSON.stringify(room));
      } catch (err) {
        // storage unavailable — the page still works
      }

      navigate("/live-feedback/room", { state: room });
    } catch (err: any) {
      if (err.response?.status === 404) {
        setFeedbackError("Feedback has ended.");
        setFeedbackPin(null);
      } else {
        setFeedbackError(err.response?.data?.message || "Could not open feedback");
      }
      setJoiningFeedback(false);
    }
  };

  // Used only to hide the rank section on the "leaderboard" phase below, for the
  // final question — its rank stays reserved for the host's Continue-triggered reveal.
  // Normal live flow: question is still set from before the leaderboard appeared.
  // Reconnect catch-up: question is null (never replayed), so trust the flag the
  // server attached to leaderboard:me instead — see socket/index.ts's ACTIVE branch.
  const isLastQuestionLeaderboard = question
    ? question.questionNumber === question.totalQuestions
    : !!myEntry?.isFinalQuestion;

  // Shared between the "waiting" phase (joined, game not started yet) and
  // the "answered" phase (submitted, waiting for others) — same carousel,
  // same state, so a student picking up a Slide Puzzle while waiting for the
  // host to start can keep playing it without any special-casing.
  const waitingGamesCarousel = (
    <div className="flex items-center gap-2 mb-2">
      <button
        onClick={() => goToGame(-1)}
        aria-label="Previous game"
        className="w-9 h-9 shrink-0 flex items-center justify-center rounded-full bg-brand-text/10 hover:bg-brand-text/20 transition"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 18l-6-6 6-6" />
        </svg>
      </button>

      <div className="flex-1 min-w-0">
        <p className="text-brand-text/40 text-xs mb-1 truncate">
          {WAITING_GAME_LABELS[waitingGameOrder[activeGameIndex]]} ({activeGameIndex + 1}/{waitingGameOrder.length})
        </p>
        {waitingGameOrder[activeGameIndex] === "tap" && (
          <div className="relative w-full h-40 bg-brand-text/5 rounded-xl overflow-hidden mb-2">
            <button
              onClick={() => {
                setTapCount((c) => c + 1);
                randomizeTarget();
              }}
              style={{ left: `${targetPos.x}%`, top: `${targetPos.y}%` }}
              className="absolute w-10 h-10 -translate-x-1/2 -translate-y-1/2 bg-brand-accent rounded-full active:scale-90 transition-transform"
              aria-label="Tap the target"
            />
          </div>
        )}
        {waitingGameOrder[activeGameIndex] === "tap" && (
          <p className="text-brand-text/40 text-xs">Taps: {tapCount}</p>
        )}
        {waitingGameOrder[activeGameIndex] === "rps" && <RockPaperScissorsGame key={`rps-${gameRound}`} />}
        {waitingGameOrder[activeGameIndex] === "slide" && <SlidePuzzleGame key={`slide-${gameRound}`} />}
        {waitingGameOrder[activeGameIndex] === "memory" && <MemoryMatchGame key={`memory-${gameRound}`} />}
        {waitingGameOrder[activeGameIndex] === "tictactoe" && <TicTacToeGame key={`ttt-${gameRound}`} />}
      </div>

      <button
        onClick={() => goToGame(1)}
        aria-label="Next game"
        className="w-9 h-9 shrink-0 flex items-center justify-center rounded-full bg-brand-text/10 hover:bg-brand-text/20 transition"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 18l6-6-6-6" />
        </svg>
      </button>
    </div>
  );

  // Shared between the "waiting" and "leaderboard" phases — sending a
  // reaction is now allowed on both (never during intro/question/answered,
  // see socket/index.ts's own phase check), so this is defined once here
  // and reused rather than duplicated per phase.
  const reactionWidget = (
    <>
      <button
        ref={reactionButtonRef}
        onClick={() => setShowReactions((v) => !v)}
        title="Send a reaction"
        aria-label="Send a reaction"
        className="fixed bottom-6 right-6 z-30 w-12 h-12 flex items-center justify-center rounded-full bg-brand-accent hover:bg-brand-accent-hover text-xl shadow-lg"
      >
        😊
      </button>
      {showReactions && (
        <div
          ref={reactionPanelRef}
          className="fixed bottom-20 right-6 z-30 w-80 chrome-surface border border-brand-text/10 rounded-2xl shadow-2xl shadow-black/50 p-3"
        >
          <div className="flex gap-1 mb-2">
            {EMOJI_CATEGORY_KEYS.map((cat) => (
              <button
                key={cat}
                onClick={() => setActiveEmojiCategory(cat)}
                className={`flex-1 text-xs font-semibold py-1.5 rounded-lg transition ${
                  activeEmojiCategory === cat
                    ? "bg-brand-accent text-black"
                    : "bg-brand-text/10 text-brand-text/70 hover:bg-brand-text/20"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-5 gap-1.5 max-h-48 overflow-y-auto">
            {EMOJI_CATEGORIES[activeEmojiCategory].map((emoji) => (
              <button
                key={emoji}
                onClick={() => handleSendReaction(emoji)}
                disabled={reactionCooldown}
                className="w-12 h-12 flex items-center justify-center text-2xl rounded-lg hover:bg-brand-text/10 disabled:opacity-40"
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );

  return (
    <div className="relative min-h-dvh bg-brand-bg text-brand-text p-6 flex flex-col items-center justify-center overflow-x-hidden">
      <SessionBrand />
      <Suspense fallback={null}>
        <ThemeToggleButton position="top-right" />
      </Suspense>

      {/* Same floating-upward animation as HostLobby.tsx's own version —
          independent random horizontal slot per reaction so several at once
          spread out instead of stacking. */}
      <style>{`
        @keyframes reactionFloatUp {
          0% { transform: translateX(-50%) translateY(0) scale(1); opacity: 1; }
          100% { transform: translateX(-50%) translateY(-70vh) scale(1.15); opacity: 0; }
        }
      `}</style>
      <div className="fixed inset-0 z-30 pointer-events-none overflow-hidden">
        {liveReactions.map((r) => (
          <div
            key={r.id}
            style={{ left: `${r.x}%`, animation: "reactionFloatUp 5s ease-out forwards" }}
            className="absolute bottom-6 flex flex-col items-center"
          >
            <span className="text-3xl">{r.emoji}</span>
            <span className="chrome-panel border border-brand-text/10 text-xs font-semibold px-2 py-0.5 rounded-full mt-1 truncate max-w-[8rem]">
              {r.displayName}
            </span>
          </div>
        ))}
      </div>

      {gameDisqualified && phase !== "ended" && phase !== "removed" && (
        <div className="fixed top-20 md:top-32 left-1/2 -translate-x-1/2 z-40 bg-red-600 text-white font-bold px-4 py-2 rounded-lg shadow-lg text-sm sm:text-base text-center w-[70vw] max-w-md">
          You've been disqualified from answering further questions (too many tab switches).
        </div>
      )}

      {!gameDisqualified && showTabSwitchWarning && (
        <div className="fixed top-16 md:top-32 left-1/2 -translate-x-1/2 z-40 bg-red-600 text-white font-bold px-4 py-2 rounded-lg shadow-lg text-sm sm:text-base text-center w-[70vw] max-w-md">
          Tab Switch Detected
        </div>
      )}

      {(phase === "countdown" || phase === "intro" || phase === "question") && showFullscreenPrompt && SUPPORTS_FULLSCREEN && isDesktopViewport && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6">
          <div className="chrome-surface border border-brand-text/10 rounded-2xl p-6 max-w-sm w-full text-center">
            <p className="text-xl font-bold text-brand-accent mb-2">Enter Full-Screen Mode</p>
            <p className="text-brand-text/70 text-sm mb-5">
              For this quiz, please switch to full-screen. Leaving full-screen, resizing the window, or switching
              tabs during a question will mark that question as unanswered.
            </p>
            <button
              onClick={handleEnterFullscreen}
              className="w-full bg-brand-accent hover:bg-brand-accent-hover text-black font-bold py-3 rounded-lg"
            >
              Enter Full-Screen
            </button>
          </div>
        </div>
      )}

      {phase === "countdown" && (
        <div className="text-center">
          <span className="text-8xl font-extrabold text-brand-accent">
            {countdownNumber > 0 ? countdownNumber : "Let's Start!"}
          </span>
        </div>
      )}

      {phase === "loading" && <p className="text-brand-text/60">Loading...</p>}

      {phase === "waiting" && (
        <>
        <div className="text-center w-full max-w-xs">
          {editingName ? (
            <div className="mb-4">
              <input
                type="text"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                autoFocus
                className="w-full bg-slate-800 text-brand-text text-center rounded-lg px-4 py-3 mb-2 outline-none focus:ring-2 focus:ring-brand-accent"
              />
              {nameError && <p className="text-brand-error text-sm mb-2">{nameError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={handleSaveName}
                  disabled={savingName}
                  className="flex-1 bg-brand-accent hover:bg-brand-accent-hover text-black font-bold rounded-lg py-2 disabled:opacity-50"
                >
                  {savingName ? "Saving..." : "Save"}
                </button>
                <button
                  onClick={() => {
                    setEditingName(false);
                    setNameDraft(displayName);
                    setNameError("");
                  }}
                  className="flex-1 bg-slate-800 hover:bg-slate-700 border border-brand-text/10 rounded-lg  hover:text-white font-bold py-2"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="py-2 items-center justify-center">
              <p className="text-xl py-2">You're in, {displayName}!</p>
              <button
                onClick={() => {
                  setNameDraft(displayName);
                  setEditingName(true);
                }}
                className="w-24 bg-brand-accent hover:bg-brand-accent-hover text-black font-bold rounded-lg py-1"
              >
                Edit
              </button>
            </div>
          )}
          <p className="text-brand-text/60">Waiting for the host to start...</p>
        </div>

        <div className="w-full max-w-md mt-4">
          {waitingGamesCarousel}
        </div>
        {allowReactions && reactionWidget}
        </>
      )}

      {phase === "intro" && intro && (
        <div className="text-center w-full max-w-sm">
          <p className="text-brand-text/70 text-lg mb-2">
            Question {intro.questionNumber} of {intro.totalQuestions}
          </p>
          {intro.showAnswers ? (
            <>
              <p className="text-base font-bold tracking-wider text-brand-accent mb-3">
                Get ready!
              </p>
              <div className="flex justify-center">
                <RichText html={intro.text} className="text-2xl font-extrabold" />
              </div>
            </>
          ) : (
            <>
              <p className="text-4xl font-extrabold text-brand-accent mb-3">
                Eyes up!
              </p>
              <p className="text-brand-text/60 text-lg">
                Look at the main screen for the question
              </p>
            </>
          )}
          <div className="w-full h-1.5 bg-brand-text/10 rounded-full mt-8 overflow-hidden">
            <div
              className="h-full bg-brand-accent"
              style={{ width: introBar, transition: `width ${intro.introSeconds}s linear` }}
            />
          </div>
        </div>
      )}

      {(phase === "question" || phase === "answered") && question && (
        <>
          <div
            style={{ "--qz": zoomScale } as CSSProperties}
            className="w-full max-w-md md:[transform:scale(var(--qz))] md:origin-top"
          >
            {/* Student's own name — question phase only, not "answered" */}
            {phase === "question" && (
              <p className="text-center text-brand-text/60 text-sm font-medium mb-1 truncate">{displayName}</p>
            )}
            <div className="flex justify-between mb-6">
              <span>
                Q{question.questionNumber}/{question.totalQuestions}
                {frozenTimeLeft !== null && (
                  <span className="ml-2 text-brand-text/40 text-xs font-normal">(answered at {frozenTimeLeft}s)</span>
                )}
              </span>
              <span className="font-extrabold text-brand-accent">{timeLeft}s</span>
            </div>

            {!gameDisqualified && (
              <p className="text-center text-brand-text/40 text-xs mb-2">
                Tab switches remaining: {Math.max(0, tabSwitchLimit - tabSwitchCount)}
              </p>
            )}

            {/* Only on the question (tile) phase — never on "answered", per the fix below */}
            {phase === "question" && question.showAnswers && (
              <div className="flex justify-center mb-4">
                <RichText html={question.text} className="text-lg font-bold" />
              </div>
            )}

            {phase === "answered" ? (
              <div className="text-center">
                <p className="text-lg text-brand-text mb-4">Answer submitted! Waiting for others...</p>

                {answerProgress && answerProgress.total > 0 && (
                  <div className="mb-6">
                    <p className="text-brand-text/60 text-sm mb-1">
                      {answerProgress.answered} / {answerProgress.total} answered
                    </p>
                    <div className="w-full h-2 bg-brand-text/10 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-brand-accent transition-all duration-300"
                        style={{ width: `${Math.min(100, (answerProgress.answered / answerProgress.total) * 100)}%` }}
                      />
                    </div>
                  </div>
                )}

                {waitingGamesCarousel}
              </div>
            ) : gameDisqualified ? (
              <div className="text-center bg-red-600/10 border border-red-600/30 rounded-xl p-6">
                <p className="text-red-400 font-bold text-lg mb-1">Disqualified</p>
                <p className="text-brand-text/70 text-sm">
                  You switched away from this tab too many times, so you can no longer answer questions for the rest of this game.
                </p>
              </div>
            ) : questionDisqualifyReason === "fullscreen" ? (
              <div className="text-center bg-red-600/10 border border-red-600/30 rounded-xl p-6">
                <p className="text-red-400 font-bold text-lg mb-1">This question can no longer be answered</p>
                <p className="text-brand-text/70 text-sm">
                  You left full-screen mode (or resized the window) during this question.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-4 select-none">
                {question.options.map((option, i) => (
                  <button
                    key={option.id}
                    onClick={() => handleAnswer(option.id)}
                    className={`${optionColors[option.colorIndex ?? i]} rounded-xl h-28 active:scale-95 transition flex items-center justify-center text-center px-2`}
                  >
                    {question.showAnswers && <RichText html={option.text} className="text-white font-bold text-sm" />}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Desktop-only zoom toggle — kept OUTSIDE the scaled wrapper above so
              the control itself never grows or shrinks with the content; the
              mouse wheel over the question/options area (handleWheelZoom,
              above) adjusts the same scale continuously. Mobile is completely
              unaffected — this button simply doesn't render there. */}
          <button
            onClick={handleZoomButtonClick}
            title={zoomScale >= ZOOM_TOGGLE_THRESHOLD ? "Zoom out" : "Zoom in"}
            className="hidden md:flex fixed bottom-24 right-6 z-20 w-12 h-12 items-center justify-center chrome-panel border border-brand-text/10 rounded-full hover:bg-brand-text/10 transition"
          >
            {zoomScale >= ZOOM_TOGGLE_THRESHOLD ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="7" />
                <path d="M21 21l-4.3-4.3M8 11h6" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="7" />
                <path d="M21 21l-4.3-4.3M11 8v6M8 11h6" />
              </svg>
            )}
          </button>
        </>
      )}

      {phase === "leaderboard" && myEntry && (
        <>
        <div className="text-center">
          <p className="text-lg text-brand-text/80 mb-3">{displayName}</p>

          {lastResult ? (
            <>
              <p className={`text-4xl font-extrabold mb-4 ${lastResult.isCorrect ? "text-green-500" : "text-red-500"}`}>
                {lastResult.isCorrect ? "Correct!" : "Wrong"}
              </p>
              {lastResult.selectedOptionId && recapOptions && (
                <div className="flex flex-col items-center gap-1 mb-4">
                  <span className="text-brand-text/60 text-sm">Your answer</span>
                  <span
                    className={`w-24 h-8 ${
                      optionColors[recapOptions.find((o) => o.id === lastResult.selectedOptionId)?.colorIndex ?? -1] || "bg-slate-700"
                    }`}
                  />
                </div>
              )}
            </>
          ) : (
            <p className="text-2xl font-bold text-brand-text/70 mb-4">No answer</p>
          )}

          <p className="text-brand-text/60 text-sm">Current Score</p>
          <p className="text-2xl font-extrabold text-brand-accent mb-4">{lastResult?.pointsAwarded ?? 0}</p>

          <p className="text-brand-text/60 text-sm">Total Score</p>
          <p className="text-4xl font-extrabold text-brand-accent">{myEntry.score}</p>

          {/* Shown once genuinely "on a streak" (2+), same threshold as the
              host's own Top 5 badge — avoids clutter at 0/1. */}
          {currentStreak >= 2 && (
            <p className="mt-3 text-orange-400 font-bold">🔥 {currentStreak} in a row!</p>
          )}

          {/* The final question's rank stays reserved for the host's Continue-triggered
              reveal on the Game Over screen — every other question shows it here. */}
          {!isLastQuestionLeaderboard && (
            <div className="mt-4">
              <p className="text-brand-text/60 text-sm">Current Rank</p>
              <p className="text-xl font-bold text-brand-text">#{myEntry.rank}</p>
              {myEntry.aheadName && (
                <p className="text-white/50 text-sm mt-1">Just ahead of you: {myEntry.aheadName}</p>
              )}
            </div>
          )}
        </div>
        {allowReactions && reactionWidget}
        </>
      )}

      {phase === "removed" && (
        <div className="text-center w-full max-w-xs">
          <h2 className="text-3xl font-extrabold text-red-400 mb-4">You were removed</h2>
          <p className="text-brand-text/70 mb-6">The host removed you from this game.</p>
          <Link to="/join" className="text-brand-accent font-medium hover:underline">
            Join another session
          </Link>
        </div>
      )}

      {phase === "ended" && (
        <div className="text-center w-full max-w-xs">
          <h2 className="text-3xl font-extrabold text-brand-accent mb-6">Game Over!</h2>
          {!revealed ? (
            <>
            <div className="flex flex-col items-center justify-center gap-4 text-center">
              <div className="relative h-9 w-9">
                <div className="absolute inset-0 rounded-full border-2 border-brand-text/15 border-t-brand-text animate-spin" />
                <div className="absolute inset-1.5 rounded-full border-2 border-brand-text/15 border-b-brand-text/60 animate-spin [animation-direction:reverse] [animation-duration:1.5s]" />
              </div>

              <div className="space-y-1">
                <p className="text-brand-text/80 font-medium text-base">
                  Check the host screen for the podium!
                </p>
                <p className="text-brand-text/60 text-base">
                  Your results are coming up next...
                </p>
              </div>
            </div>

            <Link to="/" 
                onClick={() => {
                  try {
                    sessionStorage.removeItem(ROOM_KEY);
                    if (state) {
                      sessionStorage.removeItem(streakStorageKey(state.participantId));
                      sessionStorage.removeItem(tabSwitchStorageKey(state.participantId));
                      sessionStorage.removeItem(gameDisqualifiedStorageKey(state.participantId));
                    }
                  } catch (err) {
                    // ignore
                  }
                }}
                className="block mt-6 text-brand-accent font-medium hover:underline"
                >
                Join another session
              </Link>
            </>
          ) : (
            <>
              {editingName ? (
                <div className="mb-4">
                  <input
                    type="text"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    autoFocus
                    className="w-full bg-slate-800 text-brand-text text-center rounded-lg px-4 py-3 mb-2 outline-none focus:ring-2 focus:ring-brand-accent"
                  />
                  {nameError && <p className="text-brand-error text-sm mb-2">{nameError}</p>}
                  <div className="flex gap-2">
                    <button
                      onClick={handleSaveName}
                      disabled={savingName}
                      className="flex-1 bg-brand-accent hover:bg-brand-accent-hover text-black font-bold rounded-lg py-2 disabled:opacity-50"
                    >
                      {savingName ? "Saving..." : "Save"}
                    </button>
                    <button
                      onClick={() => {
                        setEditingName(false);
                        setNameDraft(displayName);
                        setNameError("");
                      }}
                      className="flex-1 bg-slate-800 hover:bg-slate-700 border border-brand-text/10 rounded-lg py-2"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-2xl font-extrabold text-brand-accent mb-1">{displayName}</p>
                  {allowNameEditAtEnd && (
                    <button
                      onClick={() => {
                        setNameDraft(displayName);
                        setEditingName(true);
                      }}
                      className="w-24 bg-brand-accent hover:bg-brand-accent-hover text-black font-bold rounded-lg py-1 mb-4"
                    >
                      Edit
                    </button>
                  )}
                </>
              )}

              {myEntry ? (
                <>
                  <p className="text-brand-text/60 text-sm">Final Score</p>
                  <p className="text-4xl font-extrabold text-brand-accent mb-4">{myEntry.score}</p>
                  <p className="text-brand-text/60 text-sm">Final Rank</p>
                  <p className="text-xl font-bold text-brand-text">#{myEntry.rank}</p>
                  {myEntry.aheadName && (
                    <p className="text-white/50 text-sm mt-1">Just ahead of you: {myEntry.aheadName}</p>
                  )}
                  {bestStreak >= 2 && (
                    <p className="text-orange-400 font-bold mt-2">🔥 Best streak: {bestStreak}</p>
                  )}
                </>
              ) : (
                <p className="text-xl">Thanks for playing, {displayName}!</p>
              )}

              {feedbackPin && (
                <button
                  onClick={handleGiveFeedback}
                  disabled={joiningFeedback}
                  className="mt-8 w-full bg-brand-accent hover:bg-brand-accent-hover text-black font-bold rounded-xl py-3 text-lg disabled:opacity-60"
                >
                  {joiningFeedback ? "Opening..." : "💬 Give feedback"}
                </button>
              )}
              {feedbackError && <p className="text-brand-error text-sm mt-3">{feedbackError}</p>}

              <Link
                to="/"
                onClick={() => {
                  try {
                    sessionStorage.removeItem(ROOM_KEY);
                    if (state) {
                      sessionStorage.removeItem(streakStorageKey(state.participantId));
                      sessionStorage.removeItem(tabSwitchStorageKey(state.participantId));
                      sessionStorage.removeItem(gameDisqualifiedStorageKey(state.participantId));
                    }
                  } catch (err) {
                    // ignore
                  }
                }}
                className="block mt-6 text-brand-accent font-medium hover:underline"
              >
                Join another session
              </Link>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- Waiting-screen mini-games (local only — never synced, never scored) ----------

const RPS_OPTIONS: { emoji: string; name: "rock" | "paper" | "scissors" }[] = [
  { emoji: "✊", name: "rock" },
  { emoji: "✋", name: "paper" },
  { emoji: "✌️", name: "scissors" },
];

function RockPaperScissorsGame() {
  const [cpuChoice, setCpuChoice] = useState<(typeof RPS_OPTIONS)[number] | null>(null);
  const [playerChoice, setPlayerChoice] = useState<(typeof RPS_OPTIONS)[number] | null>(null);
  const [result, setResult] = useState("");

  const play = (choice: (typeof RPS_OPTIONS)[number]) => {
    const cpu = RPS_OPTIONS[Math.floor(Math.random() * RPS_OPTIONS.length)];
    setPlayerChoice(choice);
    setCpuChoice(cpu);
    if (cpu.name === choice.name) setResult("It's a tie!");
    else if (
      (choice.name === "rock" && cpu.name === "scissors") ||
      (choice.name === "paper" && cpu.name === "rock") ||
      (choice.name === "scissors" && cpu.name === "paper")
    )
      setResult("You win! 🎉");
    else setResult("Computer wins!");
  };

  return (
    <div className="bg-brand-text/5 rounded-xl p-4">
      <div className="flex justify-center gap-3 mb-3">
        {RPS_OPTIONS.map((o) => (
          <button
            key={o.name}
            onClick={() => play(o)}
            className="w-12 h-12 rounded-full bg-brand-text/10 hover:bg-brand-text/20 active:scale-90 transition flex items-center justify-center text-xl"
            aria-label={o.name}
          >
            {o.emoji}
          </button>
        ))}
      </div>
      <p className="text-2xl mb-1 flex justify-center">
        🧔🏻 {playerChoice?.emoji ?? ""} <span className="text-brand-text/40 text-sm mx-1">vs</span>  🤖 {cpuChoice?.emoji ?? ""} 
      </p>
      <p className="text-brand-text/60 text-sm font-semibold min-h-[1.25rem] ">{result}</p>
    </div>
  );
}

function getSlideNeighbors(idx: number): number[] {
  const row = Math.floor(idx / 3);
  const col = idx % 3;
  const list: number[] = [];
  if (row > 0) list.push(idx - 3);
  if (row < 2) list.push(idx + 3);
  if (col > 0) list.push(idx - 1);
  if (col < 2) list.push(idx + 1);
  return list;
}

function scrambledSlideTiles(): number[] {
  const tiles = [1, 2, 3, 4, 5, 6, 7, 8, 0];
  let empty = 8;
  for (let i = 0; i < 20; i++) {
    const neighbors = getSlideNeighbors(empty);
    const pick = neighbors[Math.floor(Math.random() * neighbors.length)];
    [tiles[empty], tiles[pick]] = [tiles[pick], tiles[empty]];
    empty = pick;
  }
  return tiles;
}

function SlidePuzzleGame() {
  const [tiles, setTiles] = useState<number[]>(() => scrambledSlideTiles());
  const solved = tiles.slice(0, 8).every((v, i) => v === i + 1) && tiles[8] === 0;

  const tryMove = (idx: number) => {
    if (solved || tiles[idx] === 0) return;
    const empty = tiles.indexOf(0);
    if (!getSlideNeighbors(idx).includes(empty)) return;
    const next = [...tiles];
    [next[idx], next[empty]] = [next[empty], next[idx]];
    setTiles(next);
  };

  return (
    <div className="bg-brand-text/5 rounded-xl p-4">
      <div className="grid grid-cols-3 gap-1.5 w-36 mx-auto mb-2">
        {tiles.map((val, idx) => (
          <button
            key={idx}
            onClick={() => tryMove(idx)}
            className={`aspect-square rounded-lg flex items-center justify-center text-sm font-bold ${
              val === 0 ? "bg-transparent cursor-default" : "bg-brand-accent text-black active:scale-95 transition"
            }`}
          >
            {val === 0 ? "" : val}
          </button>
        ))}
      </div>
      <p className="text-brand-text/60 text-sm">{solved ? "Solved! 🎉" : "Arrange 1-8 in order"}</p>
    </div>
  );
}

const MEMORY_EMOJI_SETS: string[][] = [
  ["☄️", "🗼", "❄️", "🪄", "🏆", "🎆"],
  ["🎧", "🎻", "🥁", "🎸", "🎹", "🎺"],
  ["𒉭 ", "🏐", "🏴‍☠️", "🦊", "🥊", "🧣"],
  ["🍀", "🍁", "☘️", "🍂", "🍃", "🌿"],
  ["🕌", "⛪", "🏥", "🛕", "🕋", "⛩️"],
  ["⚗️", "🩺", "🧬", "💉", "🧪", "🔬"],
  ["⚾", "⚽", "🏀", "🏏", "🏸", "🎾"],
];

function shuffledMemoryEmojis(): string[] {
  const randomSetIndex = Math.floor(Math.random() * MEMORY_EMOJI_SETS.length);
  const selectedSet = MEMORY_EMOJI_SETS[randomSetIndex];

  const pairs = selectedSet.flatMap((emoji) => [emoji, emoji]);

  for (let i = pairs.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pairs[i], pairs[j]] = [pairs[j], pairs[i]];
  }
  return pairs;
}

function MemoryMatchGame() {
  const [cards] = useState<string[]>(() => shuffledMemoryEmojis());
  const [flipped, setFlipped] = useState<number[]>([]);
  const [matched, setMatched] = useState<number[]>([]);
  const [locked, setLocked] = useState(false);

  const flip = (idx: number) => {
    if (locked || flipped.includes(idx) || matched.includes(idx)) return;
    const next = [...flipped, idx];
    setFlipped(next);
    if (next.length === 2) {
      setLocked(true);
      const [a, b] = next;
      if (cards[a] === cards[b]) {
        setMatched((m) => [...m, a, b]);
        setFlipped([]);
        setLocked(false);
      } else {
        setTimeout(() => {
          setFlipped([]);
          setLocked(false);
        }, 600);
      }
    }
  };

  const allMatched = matched.length === cards.length;

  return (
    <div className="bg-brand-text/5 rounded-xl p-4">
      <div className="grid grid-cols-3 gap-2 w-full max-w-[12rem] mx-auto mb-2">
        {cards.map((emo, idx) => {
          const isFlipped = flipped.includes(idx) || matched.includes(idx);
          return (
            <button
              key={idx}
              onClick={() => flip(idx)}
              className={`aspect-square rounded-lg flex items-center justify-center text-lg transition ${
                matched.includes(idx) ? "bg-green-600 text-white" : isFlipped ? "bg-brand-text/10" : "bg-brand-accent"
              }`}
            >
              {isFlipped ? emo : ""}
            </button>
          );
        })}
      </div>
      <p className="text-brand-text/60 text-sm">{allMatched ? "All matched! 🎉" : "Find the matching pairs"}</p>
    </div>
  );
}
function TicTacToeGame() {
  const [board, setBoard] = useState<Array<"X" | "O" | null>>(Array(9).fill(null));
  const [status, setStatus] = useState("Your move");
  const [over, setOver] = useState(false);

  const checkWinner = (b: Array<"X" | "O" | null>): "X" | "O" | "draw" | null => {
    const lines = [
      [0, 1, 2],
      [3, 4, 5],
      [6, 7, 8],
      [0, 3, 6],
      [1, 4, 7],
      [2, 5, 8],
      [0, 4, 8],
      [2, 4, 6],
    ];
    for (const [a, b2, c] of lines) {
      if (b[a] && b[a] === b[b2] && b[a] === b[c]) return b[a];
    }
    return b.every((x) => x) ? "draw" : null;
  };

  const pickSmartMove = (b: Array<"X" | "O" | null>): number => {
    const empty = b.map((v, idx) => (v ? null : idx)).filter((v): v is number => v !== null);
    for (const i of empty) {
      const t = [...b];
      t[i] = "O";
      if (checkWinner(t) === "O") return i;
    }
    for (const i of empty) {
      const t = [...b];
      t[i] = "X";
      if (checkWinner(t) === "X") return i;
    }
    if (empty.includes(4) && Math.random() < 0.7) return 4;
    const corners = [0, 2, 6, 8].filter((i) => empty.includes(i));
    if (corners.length && Math.random() < 0.6) return corners[Math.floor(Math.random() * corners.length)];
    return empty[Math.floor(Math.random() * empty.length)];
  };

  const playerMove = (i: number) => {
    if (over || board[i]) return;
    const next = [...board];
    next[i] = "X";
    setBoard(next);
    const w = checkWinner(next);
    if (w) {
      setOver(true);
      setStatus(w === "draw" ? "It's a draw!" : "You win! 🎉");
      return;
    }
    setTimeout(() => {
      const pick = pickSmartMove(next);
      const afterCpu = [...next];
      afterCpu[pick] = "O";
      setBoard(afterCpu);
      const w2 = checkWinner(afterCpu);
      if (w2) {
        setOver(true);
        setStatus(w2 === "draw" ? "It's a draw!" : "Computer wins!");
      } else {
        setStatus("Your move");
      }
    }, 300);
  };

  return (
    <div className="bg-brand-text/5 rounded-xl p-4">
      <div className="grid grid-cols-3 gap-1.5 w-36 mx-auto mb-2">
        {board.map((v, i) => (
          <button
            key={i}
            onClick={() => playerMove(i)}
            className={`aspect-square rounded-lg flex items-center justify-center text-xl font-bold ${
              v === "X" ? "bg-brand-text/10 text-brand-accent" : v === "O" ? "bg-brand-text/10 text-red-400" : "bg-brand-text/10"
            }`}
          >
            {v || ""}
          </button>
        ))}
      </div>
      <p className="text-brand-text/60 text-sm">{status}</p>
    </div>
  );
}
