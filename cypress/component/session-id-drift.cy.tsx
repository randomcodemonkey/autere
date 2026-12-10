import React, { useRef } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { useSessionStream } from '../../src/frontend/hooks/useSessionStream';

// Regression: a message-less session gets a NEW pi session id when it is
// respawned (settings save, workdir change, idle restart) — the session FILE
// stays the same. The client must follow the new id, otherwise every live
// event is filtered out and the UI looks dead until a reload.

const OLD_ID = '01a25623-2b76-7762-8aab-b101d67a8c4a';
const NEW_ID = '01a25630-1111-2222-3333-444455556666';
const FILE = '/sessions/--home-autere--/2026-12-10T08-00-00-000Z_01a25623-2b76-7762-8aab-b101d67a8c4a.jsonl';

function payload(sessionId: string, sessionFile: string) {
  return {
    success: true,
    data: {
      sessionState: { sessionId, sessionFile, sessionName: 'Named session', isStreaming: false },
      sessionStats: null,
      streamHistory: [],
      historySessionId: sessionId,
      availableSessions: [],
      availableModels: [],
      extensions: [],
    },
  };
}

function Harness() {
  const params = useParams();
  const location = useLocation();
  const pageHandlerRef = useRef<(msg: any) => void>(() => {});
  const { sessionState } = useSessionStream({
    authenticated: true,
    urlSessionId: params.id,
    sseConnected: true,
    baseStatusType: 'connected',
    pageHandlerRef,
    setRestarting: () => {},
  });
  return (
    <div>
      <span data-testid="sid">{sessionState.sessionId}</span>
      <span data-testid="path">{location.pathname}</span>
      <button
        data-testid="respawned"
        onClick={() => pageHandlerRef.current({
          type: 'status',
          data: { sessionId: NEW_ID, sessionFile: FILE, sessionName: 'Named session', isStreaming: true },
        })}
      >
        status
      </button>
      <button
        data-testid="other-session"
        onClick={() => pageHandlerRef.current({
          type: 'status',
          data: { sessionId: '01a25631-aaaa-bbbb-cccc-ddddeeeeffff', sessionFile: '/sessions/other.jsonl', isStreaming: true },
        })}
      >
        other
      </button>
    </div>
  );
}

describe('useSessionStream session id drift', () => {
  it('adopts the new id of the same session file after a respawn', () => {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any) => {
        const u = String(input);
        // The mount-time activate echoes the requested id; the drifted one is
        // what the switch to NEW_ID gets back.
        const m = /\/sessions\/([^/]+)\/activate/.exec(u);
        const sid = m ? decodeURIComponent(m[1]) : OLD_ID;
        return Promise.resolve({ json: () => Promise.resolve(payload(sid, FILE)) } as any);
      };
    });
    cy.mount(
      <MemoryRouter initialEntries={[`/session/${OLD_ID}`]}>
        <Routes>
          <Route path="/session/:id" element={<Harness />} />
        </Routes>
      </MemoryRouter>,
    );
    cy.get('[data-testid="sid"]').should('have.text', OLD_ID);

    cy.get('[data-testid="respawned"]').click();
    // Navigated to the canonical id: the switch-by-id bootstrap applies it.
    cy.get('[data-testid="path"]').should('have.text', `/session/${NEW_ID}`);
    cy.get('[data-testid="sid"]').should('have.text', NEW_ID);
  });

  it('ignores a status from a different session file', () => {
    cy.window({ log: false }).then((win) => {
      win.fetch = () => Promise.resolve({ json: () => Promise.resolve(payload(OLD_ID, FILE)) } as any);
    });
    cy.mount(
      <MemoryRouter initialEntries={[`/session/${OLD_ID}`]}>
        <Routes>
          <Route path="/session/:id" element={<Harness />} />
        </Routes>
      </MemoryRouter>,
    );
    cy.get('[data-testid="sid"]').should('have.text', OLD_ID);

    cy.get('[data-testid="other-session"]').click();
    cy.get('[data-testid="path"]').should('have.text', `/session/${OLD_ID}`);
    cy.get('[data-testid="sid"]').should('have.text', OLD_ID);
  });
});
