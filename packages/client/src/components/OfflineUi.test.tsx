import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '../ui/clipboard';
import { StatsPanel } from './StatsPanel';
import { TopBar } from './TopBar';

describe('StatsPanel', () => {
  it('shows settled total rounds rather than the in-progress roundId', () => {
    const html = renderToStaticMarkup(
      <StatsPanel
        stats={{ wins: 40, losses: 63, pushes: 10, streak: 1, bestStreak: 5 }}
        roundId={114}
        phase="player-turn"
        onReset={() => {}}
      />,
    );

    expect(html).toContain('第 114 局');
    expect(html).toContain('共 113 局');
    expect(html).not.toContain('共 114 局');
  });

  it('keeps footer total strictly equal to wins + losses + pushes after settlement', () => {
    const html = renderToStaticMarkup(
      <StatsPanel
        stats={{ wins: 4, losses: 3, pushes: 2, streak: 1, bestStreak: 2 }}
        roundId={9}
        phase="round-over"
        onReset={() => {}}
      />,
    );

    expect(html).toContain('第 09 局');
    expect(html).toContain('共 9 局');
  });
});

describe('TopBar', () => {
  it('renders the exit button inside topbar__right when onExit is provided', () => {
    const html = renderToStaticMarkup(
      <TopBar muted={false} onToggleMuted={() => {}} onOpenRules={() => {}} onExit={() => {}} />,
    );

    expect(html).toContain('class="exit-button"');
    expect(html).toContain('返回首页');
    expect(html).not.toContain('screen-exit');
  });

  it('omits the exit button when onExit is not provided', () => {
    const html = renderToStaticMarkup(
      <TopBar muted={false} onToggleMuted={() => {}} onOpenRules={() => {}} />,
    );

    expect(html).not.toContain('exit-button');
  });
});

describe('copyText', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to execCommand when navigator.clipboard is unavailable on plain HTTP', async () => {
    const execCommand = vi.fn(() => true);
    const removed = vi.fn();
    const fakeTextarea = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: removed,
    };

    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', {
      body: { appendChild: vi.fn() },
      createElement: vi.fn(() => fakeTextarea),
      execCommand,
    });

    const ok = await copyText('AB23');

    expect(ok).toBe(true);
    expect(fakeTextarea.value).toBe('AB23');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(removed).toHaveBeenCalledTimes(1);
  });
});
