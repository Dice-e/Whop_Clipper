import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Loader2,
  Send,
  Settings,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { fetchOllamaStatusApi, sendAssistantChatApi } from '../api/client';
import type {
  AssistantActionLog,
  AssistantChatMessage,
  AssistantSectionTarget,
  AssistantUiTarget,
  OllamaStatusResult,
} from '../types/clipper';

interface DisplayMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  blocked?: boolean;
  usedAi?: boolean;
  modelUsed?: string;
  actions?: AssistantActionLog[];
}

interface AppAssistantDrawerProps {
  open: boolean;
  onClose: () => void;
  activeSection: AssistantSectionTarget;
  selectedCampaignId: string | null;
  onNavigate: (target: AssistantUiTarget) => void;
  onWorkspaceMutated: () => Promise<void> | void;
}

const STARTER_PROMPTS = [
  'How do I start my Cliphouse campaign?',
  'Open New Campaign importer',
  'Check my local FFmpeg, Whisper & Ollama setup',
  'What should I do next in this workspace?',
];

const INITIAL_WELCOME: DisplayMessage = {
  id: 'welcome',
  role: 'assistant',
  content:
    'Ask me anything about Whop Clipper—importing campaign rules & materials, using Clip Studio, checking Cliphouse compliance, drafting hooks/captions, or logging earnings.\n\nI can also take actions for you (like opening screens, creating a campaign from pasted rules, creating a clip range, or logging views). Note: I only accept prompts related to Whop Clipper.',
};

export function AppAssistantDrawer({
  open,
  onClose,
  activeSection,
  selectedCampaignId,
  onNavigate,
  onWorkspaceMutated,
}: AppAssistantDrawerProps) {
  const [messages, setMessages] = useState<DisplayMessage[]>([INITIAL_WELCOME]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatusResult | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetchOllamaStatusApi()
      .then((res) => {
        if (!cancelled) setOllamaStatus(res);
      })
      .catch(() => {
        if (!cancelled) setOllamaStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: 'smooth',
    });
  }, [messages, sending, open]);

  if (!open) return null;

  async function handleSend(rawText?: string) {
    const text = (rawText ?? input).trim();
    if (!text || sending) return;

    const userMsg: DisplayMessage = {
      id: `user_${Date.now()}`,
      role: 'user',
      content: text,
    };

    const nextHistory: AssistantChatMessage[] = messages
      .filter((m) => m.id !== 'welcome')
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content }));

    setMessages((prev) => [...prev, userMsg]);
    if (!rawText) setInput('');
    setError(null);
    setSending(true);

    try {
      const res = await sendAssistantChatApi({
        message: text,
        history: nextHistory,
        activeSection,
        selectedCampaignId,
      });

      const assistantMsg: DisplayMessage = {
        id: `asst_${Date.now()}`,
        role: 'assistant',
        content: res.reply,
        blocked: res.blocked,
        usedAi: res.usedAi,
        modelUsed: res.modelUsed,
        actions: res.actions,
      };
      setMessages((prev) => [...prev, assistantMsg]);

      if (res.mutatedWorkspace) {
        await onWorkspaceMutated();
      }
      if (res.navigateTo) {
        onNavigate(res.navigateTo);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Assistant request failed.');
    } finally {
      setSending(false);
    }
  }

  function handleClearChat() {
    setMessages([INITIAL_WELCOME]);
    setError(null);
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/65 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        aria-label="Whop Clipper AI Assistant"
        className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-slate-800 bg-[#0E131D] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-500/15 border border-blue-500/30 text-blue-400">
                <Bot className="h-4 w-4" />
              </div>
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Whop Clipper AI Assistant
              </h2>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                <ShieldCheck className="h-3 w-3" />
                App-Only Scope
              </span>
              {ollamaStatus?.online && ollamaStatus.selectedModel ? (
                <span className="inline-flex items-center gap-1 rounded border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-blue-300">
                  Ollama: {ollamaStatus.selectedModel}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onNavigate('local-settings')}
                  className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-200 hover:bg-amber-500/20 transition-colors"
                >
                  <Settings className="h-3 w-3" />
                  Guide Mode (Connect Ollama)
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleClearChat}
              title="Clear conversation"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors"
            >
              <Trash2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close AI Assistant"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`max-w-[90%] rounded-lg px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                  msg.role === 'user'
                    ? 'bg-blue-600 text-white'
                    : msg.blocked
                      ? 'border border-amber-500/40 bg-amber-500/10 text-amber-100'
                      : 'border border-slate-800 bg-[#131A26] text-slate-200'
                }`}
              >
                {msg.blocked && (
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>Outside Whop Clipper Scope</span>
                  </div>
                )}

                {msg.content}

                {msg.actions && msg.actions.length > 0 && (
                  <div className="mt-2.5 space-y-1 border-t border-slate-700/80 pt-2">
                    {msg.actions.map((act, idx) => (
                      <div
                        key={`${msg.id}_act_${idx}`}
                        className={`flex items-center gap-1.5 text-[11px] font-medium ${
                          act.ok ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        <span>{act.label}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}

          {sending && (
            <div className="flex items-start">
              <div className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-[#131A26] px-3.5 py-2.5 text-xs text-slate-300">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
                <span>Thinking & checking your workspace...</span>
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          )}

          {messages.length <= 1 && (
            <div className="pt-2 space-y-1.5">
              <p className="text-[11px] font-medium text-slate-400">Try asking:</p>
              <div className="flex flex-col gap-1.5">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => handleSend(prompt)}
                    className="text-left rounded-md border border-slate-800 bg-[#111722] px-3 py-2 text-xs text-slate-300 hover:border-blue-500/50 hover:text-slate-100 transition-colors"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Input Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSend();
          }}
          className="border-t border-slate-800 bg-[#0B0F17] p-3"
        >
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder="Ask how to use a screen, paste rules, or tell me to create a clip..."
              className="flex-1 resize-none rounded-md border border-slate-700 bg-[#131A26] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              aria-label="Send message"
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
