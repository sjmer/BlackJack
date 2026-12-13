import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
