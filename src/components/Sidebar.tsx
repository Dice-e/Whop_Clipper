import {
  Clapperboard,
  DollarSign,
  FolderKanban,
  ListChecks,
  Lock,
  Settings,
  X,
} from 'lucide-react';

export type NavSection = 'campaigns' | 'clip-studio' | 'publish-queue' | 'earnings';

interface SidebarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  onOpenSettings: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  stageTag: string;
  locked: boolean;
  icon: typeof FolderKanban;
}> = [
  { id: 'campaigns', label: 'Campaigns', stageTag: 'Stage 1', locked: false, icon: FolderKanban },
  { id: 'clip-studio', label: 'Clip Studio', stageTag: 'Stage 2', locked: false, icon: Clapperboard },
  { id: 'publish-queue', label: 'Publish Queue', stageTag: 'Stage 3', locked: true, icon: ListChecks },
  { id: 'earnings', label: 'Earnings', stageTag: 'Stage 4', locked: true, icon: DollarSign },
];

export function Sidebar({
  activeSection,
  onSelectSection,
  onOpenSettings,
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
              className={`group flex w-full items-center justify-between rounded-md px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-blue-500/12 text-blue-400 border border-blue-500/25'
                  : item.locked
                    ? 'text-slate-500 hover:bg-slate-800/45 hover:text-slate-300 border border-transparent'
                    : 'text-slate-300 hover:bg-slate-800/60 hover:text-slate-100 border border-transparent'
              }`}
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon className={`h-4 w-4 shrink-0 ${isActive ? 'text-blue-400' : 'text-slate-400'}`} />
                <span className="truncate">{item.label}</span>
              </span>
              {item.locked ? (
                <span className="flex items-center gap-1 text-[11px] text-slate-500 shrink-0">
                  <Lock className="h-3 w-3" />
                  <span>{item.stageTag}</span>
                </span>
              ) : (
                <span className="text-[11px] font-medium text-blue-400/90 shrink-0">
                  {item.stageTag}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom Local Settings Action */}
      <div className="border-t border-slate-800/90 p-3">
        <button
          type="button"
          onClick={() => {
            onOpenSettings();
            onCloseMobile();
          }}
          className="flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-sm font-medium text-slate-300 hover:bg-slate-800/60 hover:text-slate-100 transition-colors whitespace-nowrap"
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
