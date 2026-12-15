import React from 'react';
import { Header } from '../../src/frontend/components/Header';

// Header renders the chrome rows, so mounts need the .chrome frame around them
// (aurora's drawer handling looks the frame up from the toggle).
const mount = (props: Partial<React.ComponentProps<typeof Header>> = {}) => {
  cy.mount(
    <div className="chrome chrome--sidebar chrome--mobile-header">
      <Header
        statusType="connected"
        statusText="Idle"
        sessionId="abc123"
        sessionName={null}
        activeView="chat"
        onViewChange={cy.stub()}
        {...props}
      />
    </div>
  );
};

const mk = (id: string, name: string | null, extra: Record<string, unknown> = {}) => ({
  id, sessionFile: `f-${id}`, sessionName: name, parentSession: null,
  createdAt: 0, lastActivity: 0, cwd: null, active: true, ...extra,
});

describe('Header', () => {
  it('renders with session name when provided', () => {
    mount({ sessionId: 'abc123', runningSessions: [mk('abc123', 'My Session')] });
    cy.get('.chrome-tab-text').should('contain', 'My Session');
  });

  it('renders truncated session name when too long', () => {
    mount({ sessionName: 'A'.repeat(100), sessionId: 'abc123', runningSessions: [mk('abc123', 'A'.repeat(100))] });
    cy.get('.chrome-tab-text').should('contain', '…');
  });

  it('renders the full session ID when no name (CSS truncates, not JS)', () => {
    mount({ sessionId: 'abc123-def456', sessionName: null, runningSessions: [mk('abc123-def456', null)] });
    cy.get('.chrome-tab-text').should('contain', 'abc123-def456');
  });

  it('shows no session tab while no sessions are known (initial load)', () => {
    mount({ sessionId: null, sessionName: null });
    cy.get('.session-tab').should('not.exist');
  });

  it('renders the view menu as a dropdown with every view', () => {
    mount();
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-item').then(($items) => {
      const labels = Array.from($items).map((el) => (el.textContent || '').trim());
      // Status opens from the status pill, Sessions from the context bar
      expect(labels).to.deep.eq(['Chat', 'Files', 'Issues', 'Settings', 'Tasks', 'Tools', 'User']);
    });
  });

  it('adds the admin-only Users view for admins', () => {
    mount({ userRole: 'admin' });
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-item').contains('Users').should('exist');
  });

  it('shows the unacknowledged issue count on both the menu and the Issues item', () => {
    mount({ issueBadge: 3 });
    cy.get('.view-menu-toggle .view-badge').should('have.text', '3');
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-toggle .view-badge').should('not.be.visible');
    cy.get('.view-menu-item').contains('Issues').find('.view-badge').should('have.text', '3');
    mount({ issueBadge: 0 });
    cy.get('.view-badge').should('not.exist');
    mount({ issueBadge: 120 });
    cy.get('.view-menu-toggle .view-badge').should('have.text', '99+');
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-item').contains('Issues').find('.view-badge').should('have.text', '99+');
  });

  it('highlights the active view', () => {
    mount({ activeView: 'settings' });
    cy.get('.view-menu-label').should('contain', 'Settings');
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-item.is-active').should('contain', 'Settings').and('have.attr', 'aria-current', 'page');
    cy.get('.view-menu-item').contains('Chat').should('not.have.class', 'is-active');
  });

  it('calls onViewChange when a view is selected', () => {
    const onViewChange = cy.stub().as('onViewChange');
    mount({ onViewChange });
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-item').contains('Settings').click();
    cy.get('@onViewChange').should('have.been.calledWith', 'settings');
  });

  it('shows the active view as the toggle label', () => {
    mount({ activeView: 'settings' });
    cy.get('.view-menu-label').should('contain', 'Settings');
    mount({ activeView: 'chat' });
    cy.get('.view-menu-label').should('contain', 'Chat');
  });

  it('opens and closes the dropdown', () => {
    const onViewChange = cy.stub().as('onViewChange');
    mount({ onViewChange });
    cy.get('.view-menu-dropdown').should('not.be.visible');
    cy.get('.view-menu-toggle').click({ force: true });
    cy.get('.view-menu-dropdown').should('be.visible');
    cy.get('.view-menu-item').should('have.length', 7);
    cy.get('.view-menu-item.is-active').should('contain', 'Chat');
    cy.get('.view-menu-item').contains('Files').click({ force: true });
    cy.get('@onViewChange').should('have.been.calledWith', 'edits');
    cy.get('.view-menu-dropdown').should('not.be.visible');
  });

  it('selected session tab click opens the chat view', () => {
    const onViewChange = cy.stub().as('onViewChange');
    mount({ sessionId: 'abc123', onViewChange, runningSessions: [mk('abc123', 'My Session')] });
    cy.get('.session-tab-item.is-active .session-tab').click({ force: true });
    cy.get('@onViewChange').should('have.been.calledWith', 'chat');
  });

  it('opens the status page from the status pill', () => {
    const onViewChange = cy.stub().as('onViewChange');
    mount({ onViewChange });
    cy.get('.status-badge').click({ force: true });
    cy.get('@onViewChange').should('have.been.calledWith', 'status');
    mount({ onViewChange, activeView: 'status' });
    cy.get('.status-badge').should('have.attr', 'aria-current', 'page');
  });

  it('links the context title to the current chat session', () => {
    const onViewChange = cy.stub().as('onViewChange');
    mount({ sessionName: 'my session', activeView: 'settings', onViewChange });
    cy.get('.chrome-context-title-link').should('contain', 'my session').click({ force: true });
    cy.get('@onViewChange').should('have.been.calledWith', 'chat');
  });

  it('opens the sessions view and the new-session form from the context bar', () => {
    const onViewChange = cy.stub().as('onViewChange');
    const onNewSession = cy.stub().as('onNewSession');
    mount({ onViewChange, onNewSession, activeView: 'chat' });
    cy.get('.chrome-context-actions').contains('Sessions').click({ force: true });
    cy.get('@onViewChange').should('have.been.calledWith', 'sessions');
    cy.get('.chrome-context-actions').contains('New session').click({ force: true });
    cy.get('@onNewSession').should('have.been.calledOnce');
  });

  it('status pill carries the connection state', () => {
    mount({ statusType: 'streaming', statusText: 'Working' });
    cy.get('.status-badge.status-streaming').should('exist');
    cy.get('.status-badge .connection-dot.dot-yellow').should('exist');
  });

  it('shows disconnected styling on the status pill', () => {
    mount({ statusType: 'disconnected', statusText: 'Disconnected' });
    cy.get('.status-badge.status-disconnected .connection-dot.dot-red').should('exist');
  });

  it('mobile: the header stays in the bar and opens the drawer', () => {
    cy.viewport(375, 667);
    mount({ sessionId: 'abc123', sessionName: 'My Session', runningSessions: [mk('abc123', 'My Session')] });
    // bar: menu toggle + context title + actions, all in the header
    cy.get('.chrome-header [data-chrome-toggle]').should('be.visible');
    cy.get('.chrome-bar-title').should('be.visible').and('contain', 'My Session');
    cy.get('.chrome-header .status-badge').should('be.visible');
    cy.get('.chrome').should('not.have.class', 'is-open');
    cy.get('[data-chrome-toggle]').click({ force: true });
    cy.get('.chrome').should('have.class', 'is-open');
    // No close button of its own: the bar toggle sits right above the drawer
    cy.get('.chrome-nav-region [data-chrome-close]').should('not.be.visible');
    cy.get('.chrome-header [data-chrome-toggle]').click({ force: true });
    cy.get('.chrome').should('not.have.class', 'is-open');
  });

  it('mobile: the bar title truncates instead of pushing the actions out', () => {
    cy.viewport(320, 600);
    mount({ sessionId: 'abc123', sessionName: 'A'.repeat(80), runningSessions: [mk('abc123', 'A'.repeat(80))] });
    cy.get('.chrome-bar-title').then(($t) => {
      const el = $t[0];
      expect(el.scrollWidth).to.be.greaterThan(el.clientWidth);
      expect(el.getBoundingClientRect().right).to.be.lessThan(
        (document.querySelector('.chrome-header .status-badge') as HTMLElement).getBoundingClientRect().left,
      );
    });
  });
});

describe('Header running-session tabs', () => {
  const tabs = [mk('s1', 'Worker A'), mk('s2', null)];

  it('renders recent running sessions plus the selected slot', () => {
    mount({ runningSessions: tabs as any });
    cy.get('.session-tab').should('have.length', 3);
    cy.get('.session-tab').contains('Worker A').should('not.have.attr', 'aria-current');
  });

  it('renders no tabs when none provided', () => {
    mount();
    cy.get('.session-tab').should('not.exist');
  });

  it('defaults to eight sessions and respects the configured limit', () => {
    const sessions = Array.from({ length: 10 }, (_, i) => mk(`s${i}`, `Session ${i}`, { lastActivity: i }));
    mount({ runningSessions: sessions as any, sessionId: 's0' });
    cy.get('.session-tabs > .session-tab-item').should('have.length', 8);
    mount({ runningSessions: sessions as any, sessionId: 's0', sessionTabLimit: 2 });
    cy.get('.session-tabs > .session-tab-item').should('have.length', 2);
  });

  it('shows full-name tooltips and keeps pinned idle sessions first alphabetically beyond the cap', () => {
    const longName = 'A'.repeat(90);
    const sessions = [
      mk('current', 'Current', { sessionFile: 'current-file', lastActivity: 100 }),
      mk('recent', longName, { sessionFile: 'recent-file', lastActivity: 90 }),
      mk('zulu', 'Zulu archive', { sessionFile: 'zulu-file', lastActivity: 1, active: false }),
      mk('alpha', 'Alpha archive', { sessionFile: 'alpha-file', lastActivity: 0, active: false }),
    ];
    const onTogglePinnedSession = cy.stub().as('togglePin');
    mount({
      sessionId: 'current', runningSessions: sessions as any, sessionTabLimit: 2,
      pinnedSessionFiles: ['zulu-file', 'alpha-file', 'recent-file'], onTogglePinnedSession,
    });
    cy.get('.session-tabs > .session-tab-item').then(($items) => {
      expect(Array.from($items).map((item) => item.querySelector('.chrome-tab-text')?.textContent?.trim()))
        .to.deep.eq([`${longName.slice(0, 62)}…`, 'Alpha archive', 'Zulu archive', 'Current']);
    });
    cy.get('.session-tab-item').first().should('have.attr', 'data-tooltip', longName);
    cy.get('.session-tab-item').first().find('.session-tab').should('have.attr', 'aria-label').and('include', longName);
    cy.get('.session-tab-pin').first().click({ force: true });
    cy.get('@togglePin').should('have.been.calledWith', sessions[1]);
  });

  it('switches immediately on tab click', () => {
    const onRunningSessionClick = cy.stub().as('onTab');
    mount({ runningSessions: tabs as any, onRunningSessionClick });
    cy.get('.session-tab').contains('Worker A').click();
    cy.get('@onTab').should('have.been.calledWith', 's1');
  });

  it('pins a session from the drawer without switching', () => {
    cy.viewport(375, 667);
    const onRunningSessionClick = cy.stub().as('onTab');
    const onTogglePinnedSession = cy.stub().as('togglePin');
    mount({ runningSessions: tabs as any, sessionId: 's1', onRunningSessionClick, onTogglePinnedSession });
    cy.get('[data-chrome-toggle]').click({ force: true });
    cy.get('.session-tab-item:has(.chrome-tab-text:contains("Worker A")) .session-tab-pin').click({ force: true });
    cy.get('@togglePin').should('have.been.calledWith', tabs[0]);
    cy.get('@onTab').should('not.have.been.called');
  });

  it('marks the working session with a yellow dot', () => {
    mount({
      runningSessions: [
        mk('s1', 'Busy', { streaming: true }),
        mk('s2', 'Selected'),
        mk('s3', 'Stopped', { active: false }),
      ] as any,
      sessionId: 's2',
    });
    cy.get('.session-tab-item:has(.chrome-tab-text:contains("Busy")) .connection-dot').should('have.class', 'dot-yellow');
    cy.get('.session-tab-item:has(.chrome-tab-text:contains("Stopped")) .connection-dot').should('have.class', 'dot-gray');
    cy.get('.session-tab-item.is-active .connection-dot').should('have.class', 'dot-green');
  });
});

describe('Header session tabs: membership stable, selected stays in place', () => {
  it('orders active sessions alphabetically, selected marked in place', () => {
    cy.viewport(375, 667);
    mount({
      sessionId: 'older',
      runningSessions: [mk('older', 'Zulu', { lastActivity: 100 }), mk('newer', 'Alpha', { lastActivity: 300 }), mk('middle', 'Mike', { lastActivity: 200 })],
    });
    cy.get('.session-tabs > .session-tab-item').then(($items) => {
      expect(Array.from($items).map((item) => item.querySelector('.chrome-tab-text')?.textContent?.trim())).to.deep.eq(['Alpha', 'Mike', 'Zulu']);
    });
    cy.get('.session-tab-item.is-active').should('contain', 'Zulu');
  });

  it('keeps alphabetical order for sessions with tied activity', () => {
    const onRunningSessionClick = cy.stub().as('onSwitch');
    mount({
      sessionId: 'x3',
      runningSessions: [mk('x1', 'delta'), mk('x2', 'charlie'), mk('x3', 'bravo'), mk('x4', 'alpha')],
      onRunningSessionClick,
    });
    cy.get('.session-tab').eq(0).should('contain', 'alpha');
    cy.get('.session-tab').eq(1).should('contain', 'bravo').and('have.attr', 'aria-current', 'page');
    cy.get('.session-tab').eq(2).should('contain', 'charlie');
    cy.get('.session-tab').eq(0).find('.chrome-tab-text').click();
    cy.get('@onSwitch').should('have.been.calledWith', 'x4');
  });

  it('selected session missing from the running list still keeps a slot', () => {
    mount({ sessionId: 'bravo-id', sessionName: 'bravo', runningSessions: [mk('s1', 'alpha'), mk('s2', 'charlie')] });
    cy.get('.session-tab').should('have.length', 3);
    cy.get('.session-tab-item.is-active').should('contain', 'bravo');
  });
});

describe('Header session tabs: name-matched reheaded sessions + room for extra', () => {
  const TABBED = mk('id-tabbed', 'autere tabbed sessions');
  const TUI = mk('id-tui', 'autere tui');
  const sessions = [TABBED, TUI];

  it('reheaded running session: selection matches by name and stays in place', () => {
    mount({ sessionId: 'resolved-999-tabbed', sessionName: 'autere tabbed sessions', runningSessions: sessions as any });
    cy.get('.session-tabs > .session-tab-item').then(($c) => {
      expect($c.length).to.eq(2);
      expect($c[0].textContent).to.contain('autere tabbed sessions');
      expect($c[0].classList.contains('is-active')).to.eq(true);
      expect($c[1].textContent).to.contain('autere tui');
      expect($c[1].querySelector('.session-tab')).to.exist;
    });
  });

  it('selecting a non-running session keeps ALL running sessions + adds slot', () => {
    mount({ sessionId: 'seed-idle', sessionName: 'idle session', runningSessions: sessions as any });
    cy.get('.session-tabs > .session-tab-item').then(($c) => {
      expect($c.length).to.eq(3);
      expect($c[0].textContent).to.contain('autere tabbed sessions');
      expect($c[1].textContent).to.contain('autere tui');
      expect($c[2].textContent).to.contain('idle session');
      expect($c[2].classList.contains('is-active')).to.eq(true);
    });
  });
});

describe('Header session tabs: idle padding below the cap', () => {
  it('shows active sessions alphabetically, then the most recent inactive sessions', () => {
    const sessions = [
      mk('r1', 'run-b', { lastActivity: 1 }), mk('r2', 'run-a', { lastActivity: 2 }),
      mk('i1', 'idle-1', { active: false, lastActivity: 10 }), mk('i2', 'idle-2', { active: false, lastActivity: 30 }),
      mk('i3', 'idle-3', { active: false, lastActivity: 20 }),
    ];
    mount({ sessionId: 'r1', sessionName: 'run-b', runningSessions: sessions as any });
    cy.get('.session-tabs > .session-tab-item').then(($c) => {
      const labels = Array.from($c).map((el) => (el.querySelector('.chrome-tab-text')?.textContent || '').trim());
      expect(labels).to.deep.eq(['run-a', 'run-b', 'idle-2', 'idle-3', 'idle-1']);
      expect($c[0].querySelector('.connection-dot')?.className).to.contain('dot-amber');
      expect($c[1].classList.contains('is-active')).to.eq(true);
      expect($c[2].querySelector('.connection-dot')?.className).to.contain('dot-gray');
    });
  });
});

describe('Header session tab delete', () => {
  const withTabs = (props: Partial<React.ComponentProps<typeof Header>> = {}) => {
    mount({
      sessionId: 'sel',
      runningSessions: [
        mk('sel', null, { sessionFile: '/a', lastActivity: 1 }),
        mk('idle-1', null, { sessionFile: '/b', lastActivity: 1, active: false }),
        mk('busy-1', null, { sessionFile: '/c', lastActivity: 2, streaming: true }),
      ] as any,
      ...props,
    });
  };

  it('confirm deletes the session (never on the viewed or busy one)', () => {
    cy.intercept('DELETE', '**/api/v1/sessions/*', { success: true }).as('del');
    const confirmStub = cy.stub(window, 'confirm').returns(true);
    withTabs();
    cy.get('.session-tab-item.is-active .session-tab-close').should('not.exist');
    cy.get('.session-tab-item:has(.dot-yellow[aria-hidden], .dot-yellow) .session-tab-close').should('not.exist');
    cy.get('.session-tab-item:has(.dot-gray) .session-tab-close').click({ force: true });
    cy.wait('@del').then(() => {
      expect(confirmStub).to.have.been.called;
    });
  });
});

describe('Header impersonation', () => {
  it('shows no warning pill without an active impersonation', () => {
    mount();
    cy.get('[data-testid="impersonation-badge"]').should('not.exist');
  });

  it('names the target on a warning pill next to the status badge', () => {
    mount({ impersonating: { admin: 'admin', target: 'bob' } });
    cy.get('.chrome-actions .status-badge').first().should('contain', 'Idle');
    cy.get('[data-testid="impersonation-badge"]')
      .should('contain', 'Impersonating bob')
      .and('have.class', 'impersonation-badge');
  });

  it('opens a modal with the original and current user plus a stop action', () => {
    mount({ impersonating: { admin: 'admin', target: 'bob' } });
    cy.get('.modal-overlay.open').should('not.exist');
    cy.get('[data-testid="impersonation-badge"]').click();
    cy.get('.modal-overlay.open .modal-impersonation').should('be.visible');
    cy.get('.modal-overlay.open .detail-row').eq(0).should('contain', 'Original user').and('contain', 'admin');
    cy.get('.modal-overlay.open .detail-row').eq(1).should('contain', 'Current user').and('contain', 'bob');
    cy.get('.modal-overlay.open .btn-warning').should('contain', 'Stop impersonating');
    cy.get('.modal-overlay.open .modal-close').click();
    cy.get('.modal-overlay.open').should('not.exist');
  });
});
