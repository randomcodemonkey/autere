import React from 'react';

/** Disclosure caret for collapsible rows: points right when closed. */
export const Caret: React.FC<{ open: boolean }> = ({ open }) => (
  <i className={`fa-solid ${open ? 'fa-caret-down' : 'fa-caret-right'}`} aria-hidden="true" />
);
