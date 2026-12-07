// Component test support file
import { mount } from '@cypress/react18';
// The real stylesheet stack: aurora first, then the app's own rules. Without it
// components mount unstyled and computed-style assertions prove nothing.
import '@randomcodemonkey/aurora';
import '@randomcodemonkey/aurora/aurora.css';
import '@randomcodemonkey/aurora/fontawesome.css';
import '../../../src/frontend/styles.scss';

// Add mount command to Cypress
declare global {
  namespace Cypress {
    interface Chainable {
      mount: typeof mount;
    }
  }
}

Cypress.Commands.add('mount', mount);
