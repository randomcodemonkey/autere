import React from 'react';
import { PendingMessagesModal } from '../../src/frontend/components/PendingMessagesModal';

const entry = (id: string, text: string, author = 'alice') => ({ id, text, author });

describe('PendingMessagesModal', () => {
  it('lists steer and follow-up messages with their queue type and author', () => {
    cy.mount(
      <PendingMessagesModal
        steer={[entry('s1', 'first', 'alice')]}
        followUp={[entry('f1', 'second', 'bob')]}
        onClose={cy.stub()}
        onCancel={cy.stub()}
        onSave={cy.stub()}
      />,
    );
    cy.get('.pending-message').should('have.length', 2);
    cy.get('.pending-message').eq(0).find('.badge').should('have.text', 'Steer');
    cy.get('.pending-message').eq(1).find('.badge').should('have.text', 'Follow-up');
    cy.get('.pending-message-author').eq(0).should('have.text', 'alice');
    cy.get('.pending-message-author').eq(1).should('have.text', 'bob');
    cy.get('.pending-message-text').eq(1).should('have.value', 'second');
  });

  it('says so when nothing is queued', () => {
    cy.mount(<PendingMessagesModal steer={[]} followUp={[]} onClose={cy.stub()} onCancel={cy.stub()} onSave={cy.stub()} />);
    cy.contains('.alert.info', 'Nothing is queued').should('exist');
  });

  it('cancels a queued message by its stable id', () => {
    const onCancel = cy.stub().resolves(true).as('cancel');
    cy.mount(<PendingMessagesModal steer={[entry('q1', 'drop me')]} followUp={[]} onClose={cy.stub()} onCancel={onCancel} onSave={cy.stub()} />);
    cy.contains('.pending-message button', 'Cancel').click();
    cy.get('@cancel').should('have.been.calledWith', 'q1', 'drop me');
  });

  it('saves an edited message with its id and queue type', () => {
    const onSave = cy.stub().resolves(true).as('save');
    cy.mount(<PendingMessagesModal steer={[entry('q1', 'old')]} followUp={[]} onClose={cy.stub()} onCancel={cy.stub()} onSave={onSave} />);
    cy.get('.pending-message-text').clear().type('new');
    cy.contains('.pending-message button', 'Save').click();
    cy.get('@save').should('have.been.calledWith', 'q1', 'old', 'new', 'steer');
  });

  it('keeps the Save button disabled until the text changes', () => {
    cy.mount(<PendingMessagesModal steer={[entry('q1', 'same')]} followUp={[]} onClose={cy.stub()} onCancel={cy.stub()} onSave={cy.stub()} />);
    cy.contains('.pending-message button', 'Save').should('be.disabled');
    cy.get('.pending-message-text').type(' more');
    cy.contains('.pending-message button', 'Save').should('not.be.disabled');
  });

  it('reports an ignored edit when pi already consumed the message', () => {
    cy.mount(
      <PendingMessagesModal
        steer={[entry('q1', 'gone')]}
        followUp={[]}
        onClose={cy.stub()}
        onCancel={cy.stub().resolves(false)}
        onSave={cy.stub().resolves(true)}
      />,
    );
    cy.contains('.pending-message button', 'Cancel').click();
    cy.contains('.alert.danger', 'already processed').should('exist');
  });

  it('hides actions on another user\'s queued message for participants, but not the owner', () => {
    cy.mount(
      <PendingMessagesModal
        steer={[entry('q1', 'from alice', 'alice')]}
        followUp={[]}
        currentUser="carol"
        isOwner={false}
        onClose={cy.stub()}
        onCancel={cy.stub()}
        onSave={cy.stub()}
      />,
    );
    cy.get('.pending-message-author').should('have.text', 'alice');
    cy.contains('.pending-message button', 'Cancel').should('not.exist');
    cy.contains('.pending-message button', 'Save').should('not.exist');
    cy.get('.pending-message-text--readonly').should('have.text', 'from alice');

    cy.mount(
      <PendingMessagesModal
        steer={[entry('q2', 'from alice', 'alice')]}
        followUp={[]}
        currentUser="carol"
        isOwner={true}
        onClose={cy.stub()}
        onCancel={cy.stub()}
        onSave={cy.stub()}
      />,
    );
    cy.contains('.pending-message button', 'Cancel').should('exist');
  });

  it('allows a participant to cancel their own queued message', () => {
    cy.mount(
      <PendingMessagesModal
        steer={[entry('q1', 'mine', 'carol')]}
        followUp={[]}
        currentUser="carol"
        isOwner={false}
        onClose={cy.stub()}
        onCancel={cy.stub()}
        onSave={cy.stub()}
      />,
    );
    cy.contains('.pending-message button', 'Cancel').should('exist');
  });
});
