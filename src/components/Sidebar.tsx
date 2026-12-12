import {
  Bot,
  Bug,
  Clapperboard,
  DollarSign,
  FolderKanban,
  HelpCircle,
  ListChecks,
  RefreshCw,
  Settings,
  X,
} from 'lucide-react';

export type NavSection = 'campaigns' | 'clip-studio' | 'publish-queue' | 'earnings';

interface SidebarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  onOpenAssistant: () => void;
  onOpenSettings: () => void;
  onOpenUpdates: () => void;
  onOpenHelp: () => void;
  onOpenBugReport: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: typeof FolderKanban;
}> = [
  { id: 'campaigns', label: 'Campaigns', icon: FolderKanban },
  { id: 'clip-studio', label: 'Clip Studio', icon: Clapperboard },
  { id: 'publish-queue', label: 'Publish Queue', icon: ListChecks },
  { id: 'earnings', label: 'Earnings', icon: DollarSign },
];

export function Sidebar({
  activeSection,
  onSelectSection,
  onOpenAssistant,
  onOpenSettings,
  onOpenUpdates,
  onOpenHelp,
  onOpenBugReport,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const sidebarContent = (
    <div className="flex h-full w-60 flex-col bg-[#0E131D] border-r border-slate-800/90">
      {/* Brand Wordmark */}
      <div className="flex h-16 items-center justify-between px-5 border-b border-slate-800/90">
        <span className="font-display text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
          Whop Clipper
        </span>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation"
          className="lg:hidden rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Primary Workspace Navigation */}
      <nav aria-label="Workspace navigation" className="flex-1 px-3 py-5 space-y-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectSection(item.id);
                onCloseMobile();
              }}
              className={`group flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-blue-500/12 text-blue-400 border border-blue-500/25'
                  : 'text-slate-300 hover:bg-slate-800/60 hover:text-slate-100 border border-transparent'
              }`}
            >
              <Icon className={`h-4 w-4 shrink-0 ${isActive ? 'text-blue-400' : 'text-slate-400'}`} />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Bottom Utility & Settings Actions */}
      <div className="border-t border-slate-800/90 p-3 space-y-1">
        <button
          type="button"
          onClick={() => {
            onOpenAssistant();
            onCloseMobile();
          }}
          className="flex w-full items-center gap-2.5 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs font-medium text-blue-300 hover:bg-blue-500/20 hover:text-blue-200 transition-colors whitespace-nowrap"
        >
          <Bot className="h-3.5 w-3.5 text-blue-400 shrink-0" />
          <span>AI Assistant</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenUpdates();
            onCloseMobile();
          }}
          className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800/60 hover:text-slate-100 transition-colors whitespace-nowrap"
        >
          <RefreshCw className="h-3.5 w-3.5 text-slate-400 shrink-0" />
          <span>Check Updates</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenHelp();
            onCloseMobile();
          }}
          className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800/60 hover:text-slate-100 transition-colors whitespace-nowrap"
        >
          <HelpCircle className="h-3.5 w-3.5 text-slate-400 shrink-0" />
          <span>Help</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenBugReport();
            onCloseMobile();
          }}
          className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800/60 hover:text-slate-100 transition-colors whitespace-nowrap"
        >
          <Bug className="h-3.5 w-3.5 text-slate-400 shrink-0" />
          <span>Report Bug</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenSettings();
            onCloseMobile();
          }}
          className="flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-sm font-medium text-slate-200 hover:bg-slate-800/60 hover:text-slate-100 transition-colors whitespace-nowrap"
        >
          <Settings className="h-4 w-4 text-slate-400 shrink-0" />
          <span>Local Settings</span>
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop persistent sidebar */}
      <aside className="hidden lg:block lg:w-60 lg:shrink-0">
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {/* Mobile slide-out drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full">{sidebarContent}</div>
        </div>
      )}
    </>
  );
}
