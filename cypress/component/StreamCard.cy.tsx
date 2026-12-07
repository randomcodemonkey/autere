import React from 'react';
import '../../src/frontend/styles.scss';
import { storageKey } from '../../src/frontend/storage';
import { StreamCard } from '../../src/frontend/components/StreamCard';
import type { StreamMessage } from '../../src/frontend/types';

// Build a large (1408x768) PNG at runtime to mimic a real generated image
function makeBigPng(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 1408; canvas.height = 768;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'green'; ctx.fillRect(0, 0, 1408, 768);
  return canvas.toDataURL('image/png').split(',')[1];
}

describe('StreamCard', () => {
  it('renders chat title', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.card-title').should('contain', 'Chat');
  });

  it('shows the session name next to the title when set', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} sessionName="Kymi threshold watch" />);
    cy.get('.card-title .chat-session-name').should('have.text', 'Kymi threshold watch');
    cy.get('.card-title').should('contain', 'Chat');
    cy.get('.chat-session-name').should('have.attr', 'title', 'Kymi threshold watch');
    cy.get('.chat-session-name').should('have.css', 'text-transform', 'none');
    cy.get('.chat-session-name').should('have.css', 'text-overflow', 'ellipsis');
  });

  it('hides the session name when the session has none', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} sessionId="01a188d2-4de0-77a9-80d5-3fa7ab365e9c" sessionName={null} />);
    cy.get('.chat-session-name').should('not.exist');
    cy.get('.card-title').should('not.contain', '01a188d2');
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} sessionName="   " />);
    cy.get('.chat-session-name').should('not.exist');
  });

  it('renders three filter toggles, then search as its own icon action', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-filters .btn').should('have.length', 3);
    cy.get('.stream-filters .btn').eq(0).should('contain', 'thinking');
    cy.get('.stream-filters .btn').eq(1).should('contain', 'tools');
    cy.get('.stream-filters .btn').eq(2).should('contain', 'edits');
    // Search is an action, not a toggle: icon-only ghost button after the group
    cy.get('.stream-filters .stream-search-btn').should('not.exist');
    cy.get('.stream-search-btn').should('have.class', 'btn-ghost');
    cy.get('.stream-search-btn .fa-magnifying-glass').should('exist');
    cy.get('.stream-search-btn').should('have.attr', 'aria-label').and('contain', 'Search');
    // On toggles are plain grey buttons; switching one off makes it a ghost
    cy.get('.stream-filters .btn').eq(0).should('not.have.class', 'btn-ghost');
    cy.get('.stream-filters .btn').eq(0).click();
    cy.get('.stream-filters .btn').eq(0).should('have.class', 'btn-ghost');
    cy.get('.stream-filters .btn').eq(0).click();
    cy.get('.stream-filters .btn').eq(0).should('not.have.class', 'btn-ghost');
  });

  it('opens the session search modal from the search button', () => {
    cy.intercept('GET', '**/api/v1/session/search*', { success: true, data: { hits: [], total: 0, truncated: false } }).as('search');
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} sessionId="s1" />);
    cy.get('.modal-chat-search').parents('.modal-overlay').should('not.have.class', 'open');
    cy.get('.stream-search-btn').click();
    cy.get('.modal-chat-search').parents('.modal-overlay').should('have.class', 'open');
    cy.get('.modal-chat-search').should('contain', 'Search session');
    cy.get('.chat-search-input').type('kymi');
    cy.wait('@search').its('request.url').should('include', 'sessionId=s1');
  });

  it('renders user messages', () => {
    const messages: StreamMessage[] = [
      { role: 'user', text: 'Hello world', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-msg').should('have.length', 1);
    cy.get('.stream-role-user').should('contain', 'user');
    cy.get('.stream-text').should('contain', 'Hello world');
  });

  it('renders assistant messages', () => {
    const messages: StreamMessage[] = [
      { role: 'assistant', text: 'I can help with that.', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-role-assistant').should('contain', 'assistant');
  });

  it('renders streaming indicator for active messages', () => {
    const messages: StreamMessage[] = [
      { role: 'assistant', text: 'Still typing...', streaming: true },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={true} onNewSession={cy.stub()} />);
    cy.get('.stream-cursor').should('exist');
  });

  it('renders thinking messages', () => {
    const messages: StreamMessage[] = [
      { role: 'thinking', text: 'Let me think about this...', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-role-thinking').should('contain', 'thinking');
  });

  it('shows scroll button when scrolled up, switching label on new messages', () => {
    const messages: StreamMessage[] = Array.from({ length: 60 }, (_, i) => (
      { role: 'user', text: 'Message ' + i, streaming: false }
    ));
    // Fixed-height flex wrapper makes .stream-box actually scrollable
    cy.mount(
      <div style={{ height: 300, display: 'flex', flexDirection: 'column' }}>
        <StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />
      </div>
    );
    // Autoscroll on mount → at bottom → button hidden.
    // The mount autoscroll runs in React's async passive-effect flush, so
    // give it a tick to land before scrolling up (otherwise it can fire
    // after our scroll-up and yank the box back to the bottom).
    cy.get('.scroll-to-bottom').should('not.exist');
    cy.wait(100);
    cy.get('.scroll-to-bottom').should('not.exist');
    // Scroll up → button appears with default label
    cy.get('.stream-box').then(($box) => {
      $box[0].scrollTop = 0;
      $box[0].dispatchEvent(new Event('scroll'));
    });
    cy.get('.scroll-to-bottom').should('contain', 'Scroll to bottom');
    // Click → back at bottom → button hidden again
    cy.get('.scroll-to-bottom').click();
    cy.get('.scroll-to-bottom').should('not.exist');
  });

  it('renders tool result messages', () => {
    const messages: StreamMessage[] = [
      { role: 'toolResult', text: '[bash] output here', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-tool-output').should('contain', '[bash] output here');
  });

  it('renders images attached to tool result messages', () => {
    const messages: StreamMessage[] = [
      {
        role: 'toolResult',
        text: 'Here is your image',
        streaming: false,
        images: [{ mimeType: 'image/png', data: 'aGVsbG8=' }],
      },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-images .stream-image')
      .should('have.length', 1)
      .and('have.attr', 'src', 'data:image/png;base64,aGVsbG8=');
  });

  it('stays scrolled to bottom when the chat input expands on focus', () => {
    const messages: StreamMessage[] = Array.from({ length: 30 }, (_, i) => ({
      role: 'assistant',
      text: `filler message ${i}`,
      streaming: false,
    }));
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    // Wait for mount autoscroll to settle, then confirm we're at bottom
    cy.wait(150);
    cy.get('.stream-box').then(($box) => {
      const el = $box[0];
      expect(el.scrollTop + el.clientHeight).to.be.closeTo(el.scrollHeight, 2);
    });
    // Focus the input — the expanded textarea shrinks the stream box;
    // the view must remain pinned to the bottom.
    cy.get('.chat-input').focus();
    cy.wait(100);
    cy.get('.stream-box').then(($box) => {
      const el = $box[0];
      expect(el.scrollTop + el.clientHeight).to.be.closeTo(el.scrollHeight, 2);
    });
  });

  it('opens image lightbox on click and closes on click', () => {
    const messages: StreamMessage[] = [
      {
        role: 'toolResult',
        text: '',
        streaming: false,
        images: [{ mimeType: 'image/jpeg', data: 'aGVsbG8=' }],
      },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.image-lightbox').should('not.exist');
    cy.get('.stream-images .stream-image').click();
    cy.get('.image-lightbox').should('exist');
    cy.get('.image-lightbox img').should('have.attr', 'src', 'data:image/jpeg;base64,aGVsbG8=');
    // Double-click zooms in and back out
    cy.get('.image-lightbox img').dblclick();
    cy.get('.image-lightbox img').should('have.attr', 'style').and('contain', 'scale(2.5)');
    cy.get('.image-lightbox img').dblclick();
    cy.get('.image-lightbox img').should('have.attr', 'style').and('contain', 'scale(1)');
    // Wheel zooms in; tap while zoomed does NOT close
    cy.get('.image-lightbox img').trigger('wheel', { deltaY: -100 });
    cy.get('.image-lightbox img').should('have.attr', 'style').and('not.contain', 'scale(1)');
    cy.get('.image-lightbox img').click();
    cy.get('.image-lightbox').should('exist');
    // Tap on the backdrop (not the image) closes
    cy.get('.image-lightbox').click('topLeft');
    cy.get('.image-lightbox').should('not.exist');
  });

  it('shows a save button for displayed images', () => {
    const messages: StreamMessage[] = [
      {
        role: 'toolResult',
        text: '',
        streaming: false,
        images: [{ mimeType: 'image/png', data: 'aGVsbG8=' }],
      },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-images .stream-image-save')
      .should('have.length', 1)
      .and('contain', 'Save image');
  });

  it('renders image-only messages with no text', () => {
    const messages: StreamMessage[] = [
      {
        role: 'toolResult',
        text: '',
        streaming: false,
        images: [{ mimeType: 'image/jpeg', data: 'aGVsbG8=' }],
      },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-images .stream-image').should('have.length', 1);
  });

  it('hides thinking messages when filter is off', () => {
    // Set localStorage to hide thinking
    localStorage.setItem(storageKey('autere-filter-thinking'), 'off');
    const messages: StreamMessage[] = [
      { role: 'thinking', text: 'Hidden thought', streaming: false },
      { role: 'assistant', text: 'Visible response', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-msg').should('have.length', 1);
    cy.get('.stream-text').should('contain', 'Visible response');
  });

  it('shows thinking messages when filter is on', () => {
    localStorage.setItem(storageKey('autere-filter-thinking'), 'on');
    const messages: StreamMessage[] = [
      { role: 'thinking', text: 'Visible thought', streaming: false },
      { role: 'assistant', text: 'Visible response', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-msg').should('have.length', 2);
  });

  it('adds working class when streaming', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={true} onNewSession={cy.stub()} />);
    cy.get('.stream-card').should('have.class', 'working');
  });

  it('renders chat input', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.chat-input').should('exist');
    cy.get('.chat-send-btn').should('contain', 'Send');
  });

  it('shows expand/collapse for long messages', () => {
    const longText = 'A'.repeat(3000);
    const messages: StreamMessage[] = [
      { role: 'assistant', text: longText, streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-text-truncated').should('contain', 'more characters');
  });

  it('collapses a long streaming tool output on arrival instead of flashing it', () => {
    const partial = Array.from({ length: 60 }, (_, i) => `output line ${i}`).join('\n');
    cy.mount(
      <StreamCard
        messages={[{ role: 'toolCall', text: '', streaming: true, toolCallId: 't1', toolCall: { name: 'bash', cmd: 'sleep 5' }, partial } as StreamMessage]}
        isStreaming
        onNewSession={cy.stub()}
      />,
    );
    // Collapsed on arrival: the head is rendered, with a toggle to expand
    cy.get('.stream-text-truncated').should('exist');
    cy.contains('output line 0').should('exist'); // the preview does not scroll
    cy.contains('output line 59').should('not.exist');
    cy.contains('more characters - click to expand').should('exist');
  });

  it('hides the expand footer for an active toolCall (expansion is via the command header)', () => {
    const longCmd = 'echo ' + 'B'.repeat(3000);
    const messages: StreamMessage[] = [
      { role: 'toolCall', text: longCmd, streaming: true, toolCallId: 't1', toolCall: { name: 'bash', cmd: longCmd } },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={true} onNewSession={cy.stub()} />);
    cy.get('.stream-text-truncated').should('not.exist');
    cy.get('.tool-call-cmd').should('exist');
  });

  it('shows the expand footer once the tool result arrives', () => {
    const longOut = 'C'.repeat(3000);
    const messages: StreamMessage[] = [
      { role: 'toolResult', text: longOut, streaming: false, toolCallId: 't1', toolCall: { name: 'bash', cmd: 'echo hi' } },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-text-truncated').should('contain', 'more characters');
  });

  it('lists models alphabetically and marks the pi default', () => {
    const models = [
      { provider: 'p', id: 'm2', name: 'Zeta' },
      { provider: 'p', id: 'm1', name: 'Alpha', isDefault: true },
      { provider: 'p', id: 'm3', name: 'Mike' },
    ];
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} model={null} models={models} />);
    cy.get('.chat-model-toggle').click();
    cy.get('.chat-model-option').then(($n) => {
      expect($n.toArray().map((el) => el.textContent)).to.deep.eq([
        'Alpha - p (default)', 'Mike - p', 'Zeta - p',
      ]);
    });
  });

  it('offers the provider-qualified value for every option', () => {
    const models = [
      { provider: 'anthropic', id: 'c2', name: 'Beta' },
      { provider: '9router', id: 'a1', name: 'Zeta' },
      { provider: 'anthropic', id: 'c1', name: 'Alpha' },
      { provider: '9router', id: 'a2', name: 'Mike' },
    ];
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()} model={null} models={models} />);
    // One flat alphabetical list, the provider always spelled out
    cy.get('.chat-model-toggle').click();
    cy.get('.chat-model-option').then(($n) => {
      expect($n.toArray().map((el) => el.getAttribute('data-value'))).to.deep.eq([
        'anthropic/c1', 'anthropic/c2', '9router/a2', '9router/a1',
      ]);
    });
  });

  it('changes the model when an option is picked', () => {
    const models = [
      { provider: 'p', id: 'm1', name: 'Alpha', isDefault: true },
      { provider: 'p', id: 'm2', name: 'Mike' },
    ];
    cy.intercept('PUT', '**/api/v1/session/model', { success: true, data: {} }).as('setModel');
    cy.mount(
      <StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()}
        model={models[0]} models={models} sessionId="s1" />,
    );
    cy.get('.chat-model-toggle').click();
    cy.get('.chat-model-option[data-value="p/m2"]').click();
    cy.wait('@setModel').its('request.body').should('deep.include', { provider: 'p', modelId: 'm2' });
  });

  it('selects the active provider/model when ids collide', () => {
    const models = [
      { provider: 'openai', id: 'gpt-5.1', name: 'GPT-5.1' },
      { provider: 'openai', id: 'gpt-5.2', name: 'GPT-5.2' },
      { provider: 'github-copilot', id: 'gpt-5.1', name: 'GPT-5.1' },
    ];
    cy.mount(
      <StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()}
        model={{ provider: 'github-copilot', id: 'gpt-5.1', name: 'GPT-5.1' }}
        models={models} />,
    );
    cy.get('.chat-model-toggle').click();
    cy.get('.chat-model-option.is-active').should('have.attr', 'data-value', 'github-copilot/gpt-5.1');
  });

  it('keeps a model the catalog does not list selectable', () => {
    const models = [{ provider: 'p', id: 'm1', name: 'Alpha' }];
    cy.mount(
      <StreamCard messages={[]} isStreaming={false} onNewSession={cy.stub()}
        model={{ provider: 'elsewhere', id: 'x9', name: 'Xenon' }} models={models} />,
    );
    cy.get('.chat-model-toggle').click();
    cy.get('.chat-model-option.is-active').should('have.attr', 'data-value', 'elsewhere/x9');
    cy.get('.chat-model-option').should('have.length', 2);
  });

  it('shows the active model on the second header row', () => {
    const model = { provider: 'openrouter', id: 'mimo-v2.3', name: 'mimo-v2.3:all' };
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={() => {}} model={model} models={[model]} />);
    cy.get('.chat-model-row').should('contain', 'model');
    cy.get('.chat-model-toggle').should('contain', 'mimo-v2.3:all');
    cy.get('.chat-model-external').should('not.exist');
  });

  it('scrolls to bottom when a filter toggle is clicked', () => {
    const longText = 'X'.repeat(3000);
    const messages: StreamMessage[] = [
      { role: 'assistant', text: longText, streaming: false },
      { role: 'user', text: 'latest message', streaming: false },
    ];
    cy.mount(<StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} />);
    cy.get('.stream-box').then(($box) => {
      // Start scrolled away from the bottom
      $box[0].scrollTop = 0;
    });
    cy.get('.stream-filters .btn').contains('tools').click();
    cy.get('.stream-box').then(($box) => {
      const b = $box[0];
      expect(b.scrollHeight - b.scrollTop - b.clientHeight).to.be.lessThan(5);
    });
  });

  it('shows Active on the model row when streaming', () => {
    cy.mount(<StreamCard messages={[]} isStreaming onNewSession={() => {}} model={null} />);
    cy.get('.chat-model-external').should('be.visible').and('contain', 'Active');
  });

  it('shows a dash on the model row when no model is set', () => {
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={() => {}} model={null} />);
    cy.get('.chat-model-name').should('contain.text', '—');
  });

  it('refetches models on every dropdown open while the list is empty', () => {
    // First open gets an empty response (e.g. idle session), second open
    // retries and gets models — the dropdown must recover without a reload.
    let call = 0;
    cy.intercept('GET', '**/api/v1/session/models', (req) => {
      call += 1;
      req.reply(call === 1
        ? { success: true, data: [] }
        : { success: true, data: [{ provider: '9router', id: 'ocg/glm-5.3-flash', name: 'glm-5.3-flash' }] });
    }).as('models');
    const onModelsFetched = cy.stub().as('onModelsFetched');
    cy.mount(<StreamCard messages={[]} isStreaming={false} onNewSession={() => {}} model={null} models={[]} onModelsFetched={onModelsFetched} />);

    // The mount fetch came back empty: the model shows as plain text
    cy.wait('@models');
    cy.get('.chat-model-name').should('have.attr', 'title').and('contain', 'click to reload');
    // Clicking it retries — no reload needed
    cy.get('.chat-model-name').click();
    cy.wait('@models');
    cy.get('@onModelsFetched').should('have.been.calledWith', [
      { provider: '9router', id: 'ocg/glm-5.3-flash', name: 'glm-5.3-flash' },
    ]);
  });
});

describe('scroll anchoring (reading position)', () => {
  // Harness keeps ONE StreamCard instance alive across prop changes —
  // same as the app, where remounting would re-run the initial autoscroll.
  function Harness({ initial }: { initial: StreamMessage[] }) {
    const [messages, setMessages] = React.useState<StreamMessage[]>(initial);
    (window as any).__setMsgs = setMessages;
    return (
      <div style={{ height: 300, display: 'flex', flexDirection: 'column' }}>
        <StreamCard messages={messages} isStreaming={false} onNewSession={() => {}} />
      </div>
    );
  }
  const mk = (i: number): StreamMessage => ({ role: 'user', text: 'Message ' + i, streaming: false });

  it('stays pinned to the same message while the user is scrolled up', () => {
    cy.mount(<Harness initial={Array.from({ length: 60 }, (_, i) => mk(i))} />);
    // Mount autoscroll → bottom; wait for it to land before scrolling up
    cy.get('.scroll-to-bottom').should('not.exist');
    cy.wait(100);
    // Scroll up, as a user would
    cy.get('.stream-box').then(($box) => {
      $box[0].scrollTop = 0;
      $box[0].dispatchEvent(new Event('scroll'));
    });
    cy.get('.scroll-to-bottom').should('contain', 'Scroll to bottom');

    // Which message is pinned at the viewport top, at which offset?
    cy.window().then(() => null); // flush prior awaits
    cy.get('.stream-box').then(($box) => {
      const box = $box[0];
      const boxTop = box.getBoundingClientRect().top;
      const kids = Array.from(box.children) as HTMLElement[];
      let anchor: HTMLElement | null = null;
      for (const el of kids) {
        if (el.getBoundingClientRect().top <= boxTop + 1) anchor = el;
        else break;
      }
      anchor = anchor ?? kids[0] ?? null;
      expect(anchor, 'anchor exists').to.not.be.null;
      return {
        key: anchor!.dataset.msgKey,
        offset: anchor!.getBoundingClientRect().top - boxTop,
      };
    }).then(({ key, offset }) => {
      expect(key, 'data-msg-key present').to.be.ok;
      // Real-world arrival: 10 new messages appended AND an earlier
      // (above-anchor) message grows taller — neither may move the reader.
      cy.window().then((w) => {
        (w as any).__setMsgs([
          mk(0), mk(1), mk(2),
          { role: 'user', text: 'Grown earlier message. ' + 'x'.repeat(4000), streaming: false },
          ...Array.from({ length: 5 }, (_, i) => mk(i + 4)),
          ...Array.from({ length: 10 }, (_, i) => mk(100 + i)),
        ]);
      });
      cy.get(`[data-msg-key='${CSS.escape(key!)}']`).then(($el) => {
        const box = document.querySelector('.stream-box') as HTMLElement;
        expect($el[0].getBoundingClientRect().top - box.getBoundingClientRect().top, 'reading offset preserved').to.be.closeTo(offset, 2);
      });
    });
  });
});

describe('image overflow (large image)', () => {
  it('image does not overflow stream-box', () => {
    const data = makeBigPng();
    const messages: StreamMessage[] = [
      { role: 'toolResult', text: '', streaming: false, images: [{ mimeType: 'image/png', data }] },
    ];
    cy.mount(<div style={{ width: 500 }}><StreamCard messages={messages} isStreaming={false} onNewSession={cy.stub()} /></div>);
    cy.get('.stream-image').should('be.visible');
    cy.get('.stream-box').then(($box) => {
      const box = $box[0];
      const img = box.querySelector('.stream-image') as HTMLImageElement;
      expect(img.complete, 'img loaded').to.be.true;
      expect(img.naturalWidth, 'natural width is large').to.equal(1408);
      expect(img.getBoundingClientRect().width, 'img constrained to box').to.be.lte(box.clientWidth);
      expect(box.scrollWidth, 'no horizontal overflow').to.be.lte(box.clientWidth);
    });
  });
});
