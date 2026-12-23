import React from 'react';
import { ChatMessage } from '../../src/frontend/components/ChatMessage';

// Minimal message fixture; ChatMessage only reads text/streaming/timestamp
// (plus optional images/file/isError) for a non-streaming text entry.
const base = { text: 'hello', streaming: false, timestamp: 1700000000000 } as any;

function mountMsg(role: string, displayText: string) {
  cy.mount(
    <ChatMessage
      msg={base}
      role={role}
      displayText={displayText}
      isAssistant={role === 'assistant'}
      isToolResult={false}
      isLong={false}
      truncLen={5000}
    />,
  );
}

describe('ChatMessage — markdown rendering', () => {
  it('renders task deliveries with a distinct task sender and a markdown body', () => {
    mountMsg(
      'taskReport',
      '[autere task] Scheduled task "Alpha" reported:\n\n**Done**, all green.',
    );
    cy.get('.stream-role-taskReport > span').should('contain', 'task');
    cy.get('.md-rendered strong').should('contain', 'Done');
    // Not styled as a system-ish bracketed text
    cy.get('.stream-text').should('not.have.class', 'stream-non-text');
  });

  it('renders user messages as markdown', () => {
    mountMsg('user', '**bold** and `code`');
    cy.get('.stream-role-user > span').should('contain', 'user');
    cy.get('.md-rendered strong').should('contain', 'bold');
    cy.get('.md-rendered code').should('contain', 'code');
  });

  for (const role of ['user', 'assistant']) {
    it(`escapes raw HTML in ${role} messages while rendering Markdown`, () => {
      mountMsg(role, '<pre>not an element</pre>\n\n**still markdown**');
      cy.get('.md-rendered pre').should('not.exist');
      cy.get('.md-rendered').should('contain.text', '<pre>not an element</pre>');
      cy.get('.md-rendered strong').should('contain', 'still markdown');
    });
  }

  it('does not restyle user messages that merely mention the marker', () => {
    mountMsg('user', 'What does [autere task] in the docs mean?');
    cy.get('.stream-role-user > span').should('contain', 'user');
  });

  it('labels user messages with the author username when present', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, author: 'alice' } as any}
        role="user"
        displayText="hello"
        isAssistant={false}
        isToolResult={false}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.stream-role-user > span').should('contain', 'alice').and('not.contain', 'user');
  });

  it('renders people chat with the author and a not-for-agent marker', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, author: 'bob' } as any}
        role="chat"
        displayText="**hi** people"
        isAssistant={false}
        isToolResult={false}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.stream-role-chat').should('contain', 'bob');
    cy.get('.stream-chat-badge').should('contain', 'people');
    cy.get('.md-rendered strong').should('contain', 'hi');
  });
});

describe('ChatMessage — ANSI tool output', () => {
  function mountTool(displayText: string) {
    cy.mount(
      <ChatMessage
        msg={base}
        role="toolResult"
        displayText={displayText}
        isAssistant={false}
        isToolResult={true}
        isLong={false}
        truncLen={5000}
      />,
    );
  }

  it('renders SGR colors and styles without showing escape codes', () => {
    mountTool('  \u001b[32m✓\u001b[0m \u001b[90mdim note\u001b[0m \u001b[1;31mbold red\u001b[0m');
    cy.get('.stream-tool-output').should('contain.text', '✓ dim note bold red');
    cy.get('.stream-tool-output').should('not.contain.text', '\u001b');
    cy.get('.stream-tool-output span').eq(0).should('have.attr', 'style').and('contain', '--ansi-2');
    cy.get('.stream-tool-output span').eq(1).should('have.attr', 'style').and('contain', '--ansi-8');
    cy.get('.stream-tool-output span').eq(2).should('have.class', 'ansi-bold').and('have.attr', 'style').and('contain', '--ansi-1');
  });

  it('drops unknown escape sequences instead of rendering them', () => {
    mountTool('a\u001b[2Kb\u001b]0;window title\u0007c\u001b(0d');
    cy.get('.stream-tool-output').should('have.text', 'abcd');
  });

  it('cannot inject markup through output text or color parameters', () => {
    mountTool(
      '\u001b[31m<script>window.__xss=1</script><img src=x onerror="window.__xss=2">'
      + '\u001b[38;2;0;0;0;background:url(https://evil)\u001b[0mok',
    );
    cy.get('.stream-tool-output script').should('not.exist');
    cy.get('.stream-tool-output img').should('not.exist');
    cy.get('.stream-tool-output').should('contain.text', '<script>window.__xss=1</script>');
    cy.window().its('__xss').should('be.undefined');
  });
});

describe('ChatMessage — streaming tool call', () => {
  it('shows the streamed partial output and the timeout while the tool runs', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: true, partial: '\u001b[32mcompiling\u001b[0m 3/4', toolCall: { name: 'bash', cmd: 'npm test', timeout: 300000 } } as any}
        role="toolCall"
        displayText="npm test"
        isAssistant={false}
        isToolResult={true}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.tool-call-header').should('contain.text', 'bash').and('contain.text', 'npm test');
    cy.get('.tool-call-timeout').should('contain.text', '5m');
    cy.get('.stream-tool-output').should('contain.text', 'compiling 3/4').and('not.contain.text', '\u001b');
    cy.get('.stream-tool-output > span').first().should('have.attr', 'style').and('contain', '--ansi-2');
  });

  it('keeps the start of the streamed output and grows the rest count when collapsed', () => {
    const full = Array.from({ length: 50 }, (_, i) => `full line ${i}`).join('\n');
    const more = `${full}\nline arriving later`;
    const mount = (partial: string) => cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: true, toolCallId: 'call1', toolCall: { name: 'bash', cmd: 'build' }, partial } as any}
        role="toolCall"
        displayText=""
        isAssistant={false}
        isToolResult={true}
        isLong={true}
        truncLen={128}
      />,
    );

    mount(full);
    // Collapsed: the head, not a tail that scrolls with every delta
    cy.get('.stream-tool-output:not(.expanded)').should('contain', 'full line 0').and('not.contain', 'full line 49');
    cy.get('.stream-text-truncated').should('contain', `${full.length - 128} more characters`);

    // More output streams in: the preview still starts at the top, the count grows
    mount(more);
    cy.get('.stream-tool-output:not(.expanded)').should('contain', 'full line 0');
    cy.get('.stream-text-truncated').should('contain', `${more.length - 128} more characters`);

    // Expanded always renders the whole stream
    cy.get('.stream-text-truncated').click();
    cy.get('.stream-tool-output.expanded').should('contain', 'full line 0').and('contain', 'line arriving later');
  });

  it('renders an empty thinking block while streaming', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: true } as any}
        role="thinking"
        displayText=""
        isAssistant={false}
        isToolResult={false}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.contains('.stream-role', 'thinking').should('exist');
    cy.get('.stream-cursor').should('exist');
    cy.get('.stream-empty-marker').should('have.text', '…');
  });

  it('keeps an empty thinking block after it ends', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: false } as any}
        role="thinking"
        displayText=""
        isAssistant={false}
        isToolResult={false}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.contains('.stream-role', 'thinking').should('exist');
    cy.get('.stream-empty-marker').should('exist');
    cy.get('.stream-cursor').should('not.exist');
  });

  it('shows the tool duration and indents nested calls', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: false, toolCall: { name: 'bash', cmd: 'npm test', durationMs: 12345 } } as any}
        role="toolCall"
        displayText="npm test"
        isAssistant={false}
        isToolResult={true}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.tool-call-duration').should('have.text', '12s');
    cy.get('.tool-call-header').should('not.have.class', 'tool-call-nested');
  });

  it('indents a nested tool call', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: false, toolCall: { name: 'read', cmd: 'a.txt', parentToolCallId: 'call_parent' } } as any}
        role="toolCall"
        displayText="a.txt"
        isAssistant={false}
        isToolResult={true}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.tool-call-header').should('have.class', 'tool-call-nested');
  });

  it('renders a call whose arguments are still streaming (no cmd yet)', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: true, toolCall: { name: 'write' } } as any}
        role="toolCall"
        displayText=""
        isAssistant={false}
        isToolResult={true}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.tool-call-header').should('contain.text', 'write');
    cy.get('.tool-call-cmd').should('not.exist');
    cy.get('.tool-call-header .stream-cursor').should('exist');
  });

  it('hides the timeout badge when the tool has none', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: true, toolCall: { name: 'read', cmd: 'read /tmp/x' } } as any}
        role="toolCall"
        displayText="read /tmp/x"
        isAssistant={false}
        isToolResult={true}
        isLong={false}
        truncLen={5000}
      />,
    );
    cy.get('.tool-call-timeout').should('not.exist');
  });
});

describe('ChatMessage — timestamps', () => {
  const mountAt = (ts: number) => cy.mount(
    <ChatMessage
      msg={{ ...base, timestamp: ts }}
      role="user"
      displayText="hello"
      isAssistant={false}
      isToolResult={false}
      isLong={false}
      truncLen={5000}
    />,
  );

  it('shows only the clock time for today', () => {
    const now = new Date();
    mountAt(now.getTime());
    cy.get('.stream-timestamp').should('have.text',
      now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  });

  it('adds the date for messages from earlier days', () => {
    const old = new Date();
    old.setDate(old.getDate() - 1);
    mountAt(old.getTime());
    cy.get('.stream-timestamp').should('contain', old.toLocaleDateString());
  });
});

describe('ChatMessage — mermaid diagrams', () => {
  const diagram = 'flowchart LR\n    A["client"] --> B["gateway"]\n    B --> C[("db")]';

  const mountWith = (text: string, streaming = false) => cy.mount(
    <ChatMessage
      msg={{ ...base, streaming }}
      role="assistant"
      displayText={text}
      isAssistant={true}
      isToolResult={false}
      isLong={false}
      truncLen={5000}
    />,
  );

  it('offers a diagram for a completed message and keeps the source', () => {
    mountWith('Look:\n\n```mermaid\n' + diagram + '\n```\n\ndone');
    cy.get('.stream-diagram-btn').should('contain', 'show diagram');
    cy.get('.md-rendered pre code').should('contain', 'flowchart LR');
  });

  it('renders the diagram into a modal', () => {
    mountWith('```mermaid\n' + diagram + '\n```');
    cy.get('.stream-diagram-btn').click();
    cy.get('.modal-diagram').should('be.visible');
    cy.get('.modal-diagram .diagram-svg svg', { timeout: 10000 }).should('exist');
    cy.get('.modal-diagram .diagram-svg svg text').should('contain', 'client');
  });

  it('recognises a diagram written without the mermaid label', () => {
    const unlabelled = 'Proposed architecture\n\n```\ngraph TD\n    A --> B\n```\n';
    mountWith(unlabelled);
    cy.get('.stream-diagram-btn').should('have.length', 1);
    mountWith('```text\ngraph LR\n    A --> B\n```');
    cy.get('.stream-diagram-btn').should('have.length', 1);
  });

  it('does not offer non-diagram code blocks', () => {
    mountWith('```js\ngraph = build_graph()\n```\n\n```\nconst x = 1;\n```');
    cy.get('.stream-diagram-btn').should('not.exist');
  });

  it('does not offer a diagram while the message streams', () => {
    mountWith('```mermaid\n' + diagram + '\n```', true);
    cy.get('.stream-diagram-btn').should('not.exist');
  });

  it('offers nothing for a message without mermaid', () => {
    mountWith('plain **markdown**');
    cy.get('.stream-diagram-btn').should('not.exist');
  });

  it('keeps a wide diagram at its own size without widening the page', () => {
    const wide = 'flowchart LR\n'
      + '    A["groups, e.g. EnvA-Non-Prod-Rancher-Application"] --> B["central keycloak realm: identity only"]\n'
      + '    B --> C["agentgateway (module 153): trusts only Env A issuer"]\n'
      + '    C --> D[("PostgreSQL (CNPG): catalog, encrypted env tokens, audit")]\n'
      + '    D --> E["registrar hook: PUT manifest every 5 min"]\n'
      + '    E --> F["admin: remove / optional review in /ui/admin"]';
    mountWith('```mermaid\n' + wide + '\n```');
    cy.get('.stream-diagram-btn').click();
    cy.get('.modal-diagram .diagram-svg svg', { timeout: 10000 }).should('exist');
    cy.get('.modal-diagram .diagram-svg svg').then(($svg) => {
      const svg = $svg[0] as SVGSVGElement;
      const box = svg.getAttribute('viewBox')!.trim().split(/\s+/).map(Number);
      // natural layout size, not stretched to the modal width
      expect(Math.round(Number(svg.getAttribute('width')))).to.eq(Math.round(box[2]));
    });
    cy.document().then((d) => {
      // the modal body scrolls; the page never does
      expect(d.documentElement.scrollWidth).to.be.at.most(d.documentElement.clientWidth);
      const body = d.querySelector('.diagram-body') as HTMLElement;
      expect(body.scrollWidth).to.be.greaterThan(body.clientWidth);
      const m = d.querySelector('.modal-diagram')!.getBoundingClientRect();
      const o = d.querySelector('.modal-overlay')!.getBoundingClientRect();
      expect(Math.abs((m.left + m.right) / 2 - (o.left + o.right) / 2)).to.be.lessThan(1);
    });
  });

  it('offers full screen and fit-to-window in the diagram dialog', () => {
    mountWith('```mermaid\n' + diagram + '\n```');
    cy.get('.stream-diagram-btn').click();
    cy.get('.modal-diagram .diagram-svg svg', { timeout: 10000 }).should('exist');
    // aurora injects the control only for dialogs that opt in
    cy.get('.modal-diagram .modal-fullscreen-toggle').click();
    cy.get('.modal-diagram').should('have.class', 'is-fullscreen');
    cy.get('.modal-diagram .modal-fullscreen-toggle').click();
    cy.get('.modal-diagram').should('not.have.class', 'is-fullscreen');
    cy.contains('.modal-diagram .btn', 'fit to window').click();
    cy.get('.diagram-body').should('have.class', 'is-fit');
    // fit zooms the drawing into the box (also upward for a small graph)
    cy.get('.modal-diagram .diagram-svg svg').then(($svg) => {
      const svg = $svg[0] as SVGSVGElement;
      const box = svg.parentElement as HTMLElement;
      expect(Math.round(svg.getBoundingClientRect().width)).to.eq(Math.round(box.clientWidth));
      // zoomed up: larger than the graph's own layout width
      expect(Number(svg.getAttribute('width'))).to.be.lessThan(box.clientWidth);
    });
    cy.contains('.modal-diagram .btn', 'reset zoom').click();
    cy.get('.diagram-body').should('not.have.class', 'is-fit');
  });

  it('gives every diagram its own button', () => {
    const first = 'flowchart LR\n    A["first"] --> B["one"]';
    const second = 'flowchart LR\n    X["second"] --> Y["two"]';
    mountWith('```mermaid\n' + first + '\n```\n\ntext between\n\n```mermaid\n' + second + '\n```');
    cy.get('.stream-diagram-btn').should('have.length', 2);
    // both sources stay in the transcript
    cy.get('.md-rendered pre code').should('have.length', 2);
    cy.get('.stream-diagram-btn').eq(1).click();
    cy.get('.modal-diagram .diagram-svg svg', { timeout: 10000 }).should('have.length', 1);
    cy.get('.modal-diagram .diagram-svg svg text').should('contain', 'second').and('not.contain', 'first');
  });

  it('offers no diagram button for a collapsed long message', () => {
    cy.mount(
      <ChatMessage
        msg={{ ...base, streaming: false }}
        role="assistant"
        displayText={'```mermaid\n' + diagram + '\n```\n\n' + 'padding text '.repeat(200)}
        isAssistant={true}
        isToolResult={false}
        isLong={true}
        truncLen={200}
      />,
    );
    cy.get('.stream-diagram-btn').should('not.exist');
    cy.get('.stream-text-truncated').click();
    cy.get('.stream-diagram-btn').should('have.length', 1);
  });
});
