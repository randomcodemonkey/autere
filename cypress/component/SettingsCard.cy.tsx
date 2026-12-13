import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { SettingsCard } from '../../src/frontend/components/SettingsCard';
import type { SettingSection } from '../../src/frontend/types';

const schema: SettingSection[] = [
  {
    id: 'images',
    label: 'Images',
    fields: [
      { key: 'imageModel', label: 'Image Model', type: 'select' as const,
        options: [ { value: 'model-a', label: 'Model A' }, { value: 'model-b', label: 'Model B' } ],
        description: 'Pick the image generation model' },
    ],
  },
];


// Backend appends personas/apiTokens sections to the schema (backend-driven
// sections since f10778a) — mirror that contract in every stub.
const backendSections = [
  { id: 'apiTokens', label: 'API Tokens', fields: [] },
  { id: 'personas', label: 'Personas', fields: [] },
];

function stubFetch(settings: Record<string, any>) {
  // Component tests run in an already-loaded page — cy.intercept and
  // window:before:load don't apply, so stub window.fetch directly.
  cy.window({ log: false }).then((win) => {
    win.fetch = (input: any, _init: any) => {
      const u = String(input);
      let data: any = { success: true };
      if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...schema, ...backendSections] };
      else if (u.includes('/api/v1/settings')) data = { success: true, data: settings };
      else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
      return Promise.resolve({ json: () => Promise.resolve(data) } as any);
    };
  });
}

describe('SettingsCard select fields', () => {
  it('renders a select with auto option and discovered models', () => {
    stubFetch({ imageModel: '' });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('select.select').should('exist');
    cy.get('select.select option').should('have.length', 3);
    cy.get('select.select option').first().should('contain', 'Auto (first available)');
    cy.get('select.select option').eq(1).should('contain', 'Model A');
  });

  it('shows the selected value', () => {
    stubFetch({ imageModel: 'model-b' });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('select.select').should('have.value', 'model-b');
  });

  it('accepts a typed model id and still offers the discovered ones', () => {
    const custom: SettingSection[] = [{
      id: 'images',
      label: 'Images',
      fields: [{ key: 'imageModel', label: 'Image Model', type: 'select' as const,
        options: [{ value: 'model-a', label: 'Model A' }], allowCustom: true }],
    }];
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any) => {
        const u = String(input);
        const data = u.includes('/api/v1/settings/schema')
          ? { success: true, data: [...custom, ...backendSections] }
          : { success: true, data: { imageModel: '' } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);

    const input = () => cy.get('.typeahead-input');
    input().click();
    cy.get('.typeahead-option').should('have.length', 2); // auto + model-a
    cy.get('.typeahead-option').contains('Model A').click();
    input().should('have.value', 'Model A');

    input().clear().type('openrouter/google/gemini-nano-banana-3');
    input().should('have.value', 'openrouter/google/gemini-nano-banana-3');
    cy.get('.typeahead-empty').should('contain', 'typed id is used as is');
  });
});

describe('SettingsCard number fields', () => {
  const numberSchema = [
    {
      id: 'chat',
      label: 'Chat',
      fields: [
        { key: 'reserveTokensPercent', label: 'Reserved context (%)', type: 'number' as const,
          description: 'Compaction reserve as % of context window (0-90)' },
      ],
    },
  ];

  function stubFetchWithSave(settings: Record<string, any>, schemaData: any) {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...schemaData, ...backendSections] };
        else if (u.includes('/api/v1/settings') && init?.method === 'PUT') data = { success: true };
        else if (u.includes('/api/v1/settings')) data = { success: true, data: settings };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
  }

  it('renders a number input with the stored value', () => {
    stubFetchWithSave({ reserveTokensPercent: 25 }, numberSchema);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('input[type="number"].input').should('have.value', '25');
  });

  it('saves the edited percentage', () => {
    stubFetchWithSave({ reserveTokensPercent: 0 }, numberSchema);
    let savedBody: any = null;
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...numberSchema, ...backendSections] };
        else if (u.includes('/api/v1/settings') && init?.method === 'PUT') {
          savedBody = JSON.parse(init.body);
          data = { success: true };
        }
        else if (u.includes('/api/v1/settings')) data = { success: true, data: { reserveTokensPercent: 0 } };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('input[type="number"].input').clear().type('30');
    cy.contains('button', 'Save').click();
    cy.wrap(null).should(() => {
      expect(savedBody).to.deep.equal({ reserveTokensPercent: '30' });
    });
  });

  it('bounds the session tab setting and updates the header after saving', () => {
    const tabSchema = [{
      id: 'chat', label: 'Chat', fields: [{ key: 'sessionTabLimit', label: 'Session tabs shown', type: 'number' as const, min: 1, max: 20 }],
    }];
    let savedBody: any = null;
    const onLimitChange = cy.stub().as('onLimitChange');
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...tabSchema, ...backendSections] };
        else if (u.includes('/api/v1/settings') && init?.method === 'PUT') {
          savedBody = JSON.parse(init.body);
          data = { success: true };
        }
        else if (u.includes('/api/v1/settings')) data = { success: true, data: { sessionTabLimit: 8 } };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} onSessionTabLimitChange={onLimitChange} /></MemoryRouter>);
    cy.get('input[type="number"].input').should('have.value', '8').and('have.attr', 'min', '1').and('have.attr', 'max', '20').clear().type('0').blur().should('have.value', '1');
    cy.get('input[type="number"].input').clear().type('22').blur().should('have.value', '20');
    cy.contains('button', 'Save').click();
    cy.wrap(null).should(() => {
      expect(savedBody.sessionTabLimit).to.eq(20);
      expect(onLimitChange).to.have.been.calledWith(20);
    });
  });
});

describe('SettingsCard per-model image sizes', () => {
  const sizeSchema: SettingSection[] = [{
    id: 'images',
    label: 'Images',
    fields: [
      { key: 'imageModel', label: 'Image Model', type: 'select' as const,
        options: [{ value: 'model-a', label: 'Model A' }, { value: 'model-b', label: 'Model B' }] },
      { key: 'imageSizes', label: 'Default size per image model', type: 'imageSizes' as const,
        options: [{ value: 'model-a', label: 'Model A' }, { value: 'model-b', label: 'Model B' }],
        description: 'Auto = the model default' },
    ],
  }];

  it('renders one size select per model and saves the map without Auto entries', () => {
    let savedBody: any = null;
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...sizeSchema, ...backendSections] };
        else if (u.includes('/api/v1/settings') && init?.method === 'PUT') {
          savedBody = JSON.parse(init.body);
          data = { success: true };
        } else if (u.includes('/api/v1/settings')) {
          data = { success: true, data: { imageModel: 'model-a', imageSizes: { 'model-a': '2K' } } };
        } else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);

    cy.get('.image-size-row').should('have.length', 2);
    cy.get('.image-size-row').eq(0).find('select').should('have.value', '2K');
    cy.get('.image-size-row').eq(0).find('select option').should('have.length', 4); // Auto + 1K/2K/4K
    cy.get('.image-size-row').eq(1).find('select').should('have.value', '');

    // model-b -> 4K, model-a -> Auto (the entry disappears)
    cy.get('.image-size-row').eq(1).find('select').select('4K');
    cy.get('.image-size-row').eq(0).find('select').select('Auto');
    cy.contains('button', 'Save').click();
    cy.wrap(null).should(() => {
      expect(savedBody.imageSizes).to.deep.equal({ 'model-b': '4K' });
    });
  });
});

describe('SettingsCard side menu', () => {
  const twoSectionSchema = [
    { id: 'images', label: 'Images', fields: [ { key: 'imageModel', label: 'Image Model', type: 'select' as const, options: [] } ] },
    { id: 'sandbox', label: 'Sandbox', fields: [ { key: 'piSandboxImage', label: 'Sandbox Image', type: 'text' as const } ] },
  ];

  function stubTwo(putSpy?: (args: any) => void) {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...twoSectionSchema, ...backendSections] };
        else if (u.includes('/api/v1/settings')) {
          if (init?.method === 'POST') { putSpy?.(init); return Promise.resolve({ json: () => Promise.resolve({ success: true, data }) } as any); }
          data = { success: true, data: { imageModel: '' } };
        } else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
  }

  it('renders category side menu and shows only the active section', () => {
    stubTwo();
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.page-nav-item').should('have.length', 4); // 2 sections + Personas + API Tokens
    cy.get('.page-nav-item').first().should('have.class', 'is-active');
    cy.get('.page-split-main select.select').should('exist');
    cy.get('.page-nav-item').eq(1).click(); // backend order: Images, Sandbox (+Personas, +API Tokens)
    cy.get('.page-split-main input.input').should('exist');
    cy.contains('.page-split-main', 'Sandbox Image').should('exist');
    cy.contains('.page-split-main', 'Image Model').should('not.exist');
  });

  it('shows the save button under the categories only when dirty; saves', () => {
    const post = (args: any) => (window as any).__post = args;
    stubTwo(post);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.page-split-side .btn-primary').should('not.exist');
    cy.get('.page-nav-item').eq(1).click();
    cy.get('.page-split-main input.input').type('img-x');
    cy.get('.page-split-side .btn-primary').should('exist');
    cy.get('.page-split-side .btn-primary').click();
    cy.get('.page-split-side .btn-primary').should('not.exist');
    cy.contains('.alert.success', 'Restarting').should('exist');
  });
});

describe('SettingsCard folderIgnores fields', () => {
  const _folderSchema = [
    {
      id: 'files',
      label: 'Files',
      fields: [
        { key: 'folderIgnores', label: 'Ignored folders', type: 'folderIgnores' as const },
      ],
    },
  ];

  // The folderIgnores schema lives inside the shared stub schema — patch it.
  beforeEach(() => { (schema as any).length = 0; schema.push({ id: 'files', label: 'Files', fields: [ { key: 'folderIgnores', label: 'Ignored folders', type: 'folderIgnores' as const } ] }); });

  it('renders rows with edits/files toggles', () => {
    stubFetch({ folderIgnores: [
      { path: '/tmp', edits: true, files: false },
      { path: 'node_modules', edits: true, files: true },
    ] });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.sortable-list-item').should('have.length', 2);
    cy.get('.sortable-list-item').first().find('input[type=text]').should('have.value', '/tmp');
    cy.get('.sortable-list-item').first().find('input[type=checkbox]').first().should('be.checked');
    cy.get('.sortable-list-item').first().find('input[type=checkbox]').eq(1).should('not.be.checked');
  });

  it('unchecking the last flag removes the row and adding appends', () => {
    stubFetch({ folderIgnores: [{ path: '.git', edits: true, files: true }] });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    // uncheck both flags on the row → row is dropped
    cy.get('.sortable-list-item input[type=checkbox]').first().uncheck();
    cy.get('.sortable-list-item input[type=checkbox]').last().uncheck();
    cy.get('.sortable-list-item').should('not.exist');
    // Add: type a path then submit — a new row with both flags on appears
    cy.get('.sortable-list-add .sortable-list-input').type('node_modules');
    cy.contains('Add folder').click();
    cy.get('.sortable-list-item').should('have.length', 1);
    cy.get('.sortable-list-item input[type=checkbox]').should('be.checked').and('have.length', 2);
    cy.get('.sortable-list-add .sortable-list-input').should('have.value', '');
  });
});

describe('SettingsCard API tokens section', () => {
  it('stays on API Tokens after clicking it (no reset to first schema section)', () => {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, _init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...schema, ...backendSections] };
        else if (u.includes('/api/v1/settings')) data = { success: true, data: {} };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        else if (u.endsWith('/api/v1/tokens')) data = { success: true, data: [] };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.contains('.page-nav-item', 'API Tokens').click();
    // the validity-reset effect used to snap selection back to the first
    // schema section (e.g. 9router/Images) here
    cy.contains('.page-nav-item', 'API Tokens').should('have.class', 'is-active');
    cy.contains('.form-section-title', 'API Tokens').should('exist');
    cy.contains('Create token').should('exist');
  });

  it('renders schema sections in backend order (no client-side sort)', () => {
    const ordered = [
      { id: 'zeta', label: 'Zulu', fields: [{ key: 'a', label: 'A', type: 'text' as const }] },
      { id: 'alpha', label: 'Alpha', fields: [{ key: 'b', label: 'B', type: 'text' as const }] },
    ];
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, _init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...ordered, ...backendSections].sort((a, b) => a.label.localeCompare(b.label)) };
        else if (u.includes('/api/v1/settings')) data = { success: true, data: {} };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.page-nav-item').then(($btns) => {
      const labels = [...$btns].map((b) => b.textContent);
      expect(labels).to.deep.eq(['Alpha', 'API Tokens', 'Personas', 'Zulu']);
    });
  });
});

describe('SettingsCard section deep links', () => {
  const twoSections = [
    { id: 'general', label: 'General', fields: [{ key: 'a', label: 'A', type: 'text' as const }] },
    { id: 'models', label: 'Models', fields: [{ key: 'b', label: 'B', type: 'text' as const }] },
  ];
  function stubTwo() {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: twoSections };
        else if (u.includes('/api/v1/settings')) data = { success: true, data: { a: 'x', b: 'y' } };
        else if (u.includes('/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
  }

  it('opens the section named in ?section= on mount', () => {
    stubTwo();
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.form-section-title', { timeout: 10000 }).should('contain', 'Models');
  });

  it('switches section on menu click (param written → back/forward restorable)', () => {
    stubTwo();
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.page-nav-item.is-active', { timeout: 10000 }).should('contain', 'General');
    cy.get('.page-nav-item').contains('Models').click();
    cy.get('.form-section-title').should('contain', 'Models');
    cy.get('.page-nav-item').contains('General').click();
    cy.get('.form-section-title').should('contain', 'General');
  });

  it('unknown ?section= falls back to the first section', () => {
    stubTwo();
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=nope']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.form-section-title', { timeout: 10000 }).should('contain', 'General');
  });
});

describe('SettingsCard models catalog table', () => {
  const modelsSchema: SettingSection[] = [
    {
      id: 'models',
      label: 'Models',
      fields: [
        { key: 'enabledModels', label: 'Enabled Models', type: 'list' },
        { key: 'modelThinkingLevels', label: 'Thinking level per model', type: 'perModel',
          perModel: { control: 'select', options: [ { value: '', label: 'pi default' }, { value: 'low', label: 'low' } ] } },
        { key: 'reserveTokensPercentByModel', label: 'Reserved context per model (%)', type: 'perModel', perModel: { control: 'number', min: 0, max: 90 } },
        { key: 'visionByModel', label: 'Image input per model', type: 'perModel',
          perModel: { control: 'select', options: [ { value: '', label: 'metadata' }, { value: 'on', label: 'image' } ] } },
      ],
    },
    { id: 'general', label: 'General', fields: [{ key: 'a', label: 'A', type: 'text' as const }] },
  ];
  const cat = [
    { provider: 'p1', id: 'm1', name: 'Model One' },
    { provider: 'p2', id: 'm2', name: 'Model Two' },
  ];

  function stubWithCatalog(settings: Record<string, any>, catalog: any[] = cat, extra: Record<string, any> = {}) {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: modelsSchema };
        else if (u.includes('/api/v1/models/available')) data = { success: true, data: catalog };
        else if (u.includes('/api/v1/settings')) data = { success: true, data: settings, ...extra };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
  }

  it('auto-loads the pi catalog; rows render stored per-model values', () => {
    stubWithCatalog({ enabledModels: ['p1/m1'], modelThinkingLevels: { 'p1/m1': 'low' }, reserveTokensPercentByModel: { 'p2/m2': '10' } });
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    // Catalog auto-loads when the section opens; Update re-reads it
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 2);
    cy.get('.models-table tbody tr').first().should('contain', 'Model One');
    // Each row names the provider its model belongs to
    cy.get('.models-table-provider').then(($p) => {
      expect($p.toArray().map((el) => el.textContent?.trim())).to.deep.eq(['p1', 'p2']);
    });
    // The full provider/model-id is visible (copy-paste into forwardedProps.model)
    cy.get('.models-table-id code').then(($c) => {
      expect($c.toArray().map((el) => el.textContent)).to.deep.eq(['p1/m1', 'p2/m2']);
    });
    // Alphabetical by name; the default model is called out outside the table
    cy.get('.models-default-name').should('have.text', 'Model One');
    cy.get('.models-table tbody tr').eq(0).find('input[type=checkbox]').should('be.checked');
    cy.get('.models-table tbody tr').eq(1).find('input[type=checkbox]').should('not.be.checked');
    // Stored per-model values show up in the row controls
    cy.contains('.models-table tbody tr', 'Model One').find('select').first().should('have.value', 'low');
    cy.contains('.models-table tbody tr', 'Model Two').find('input[type=number]').should('have.value', '10');
    cy.contains('button', 'Update available models').click();
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 2);
  });

  it('defaults to the first enabled model from any exposed provider', () => {
    stubWithCatalog({ enabledModels: ['p2/m2'] }, cat, {
      defaultProvider: 'p1',
      allowedProviders: ['p1', 'p2'],
    });
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 2);
    cy.get('.models-default-name').should('have.text', 'Model Two');
    cy.get('.models-table tbody tr').eq(1).should('have.class', 'models-row-default');
    // A model from the other exposed provider can be made the default too
    cy.contains('.models-table tbody tr', 'Model One').find('.models-set-default').click();
    cy.get('.models-default-name').should('have.text', 'Model One');
  });

  it('sorts by name, marks the default and sets a new one', () => {
    // Catalog deliberately out of name order
    stubWithCatalog({ enabledModels: ['p2/m2', 'p1/m1'] }, [
      { provider: 'p2', id: 'm2', name: 'Zeta' },
      { provider: 'p1', id: 'm1', name: 'Alpha' },
      { provider: 'p3', id: 'm3', name: 'Mike' },
    ]);
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 3);
    cy.get('.models-table-name').then(($n) => {
      expect($n.toArray().map((el) => el.textContent?.replace(/\s+/g, ' ').trim())).to.deep.eq([
        'Alpha set as default',
        'Mike set as default',
        'Zeta (default)',
      ]);
    });
    cy.get('.models-default-line').should('contain', 'Default model for new sessions').and('contain', 'Zeta');
    // The default row offers no button; every other row does
    cy.get('.models-table tbody tr.models-row-default .models-set-default').should('not.exist');
    cy.get('.models-set-default').should('have.length', 2);

    // Set Alpha as default: it moves to the head of enabledModels (enabled
    // if it was not) and Save posts that order
    let savedBody: any = null;
    cy.window({ log: false }).then((win) => {
      const real = win.fetch;
      win.fetch = (input: any, init?: any) => {
        if (String(input).includes('/api/v1/settings') && init?.method === 'PUT') savedBody = JSON.parse(init.body);
        return real(input, init);
      };
    });
    cy.contains('.models-table tbody tr', 'Alpha').find('.models-set-default').click();
    cy.get('.models-default-name').should('have.text', 'Alpha');
    cy.get('.models-table tbody tr').first().should('have.class', 'models-row-default');
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(savedBody.enabledModels).to.deep.eq(['p1/m1', 'p2/m2']);
    });
  });

  it('table controls write the same draft keys (enabled toggle appends)', () => {
    stubWithCatalog({ enabledModels: ['p1/m1'] });
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 2); // auto-loaded
    // Enable Model Two → appended to the enabledModels draft
    cy.contains('.models-table tbody tr', 'Model Two').find('input[type=checkbox]').check();
    // Thinking level select writes modelThinkingLevels
    cy.contains('.models-table tbody tr', 'Model Two').find('select').first().select('low');
    cy.contains('.models-table tbody tr', 'Model Two').find('select').first().should('have.value', 'low');
    // Edits route into the same draft keys → Save posts them all
    let savedBody: any = null;
    cy.window({ log: false }).then((win) => {
      const real = win.fetch;
      win.fetch = (input: any, init?: any) => {
        if (String(input).includes('/api/v1/settings') && init?.method === 'PUT') {
          savedBody = JSON.parse(init.body);
        }
        return real(input, init);
      };
    });
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(savedBody.enabledModels).to.deep.eq(['p1/m1', 'p2/m2']);
      expect(savedBody.modelThinkingLevels).to.deep.eq({ 'p2/m2': 'low' });
    });
  });
});

describe('SettingsCard custom models', () => {
  const modelsSchema: SettingSection[] = [
    {
      id: 'models',
      label: 'Models',
      fields: [
        { key: 'modelThinkingLevels', label: 'Thinking level per model', type: 'perModel',
          perModel: { control: 'select', options: [ { value: '', label: 'pi default' }, { value: 'low', label: 'low' } ] } },
        { key: 'reserveTokensPercentByModel', label: 'Reserved context per model (%)', type: 'perModel', perModel: { control: 'number', min: 0, max: 90 } },
        { key: 'visionByModel', label: 'Image input per model', type: 'perModel',
          perModel: { control: 'select', options: [ { value: '', label: 'metadata' }, { value: 'on', label: 'image' } ] } },
      ],
    },
    // A second section keeps the card out of its "nothing to configure" state.
    { id: 'general', label: 'General', fields: [{ key: 'a', label: 'A', type: 'text' as const }] },
  ];
  const cat = [
    { provider: 'p1', id: 'm1', name: 'Model One', contextWindow: 200000, maxTokens: 32000, reasoning: true },
    { provider: 'p2', id: 'm2', name: 'Model Two' },
  ];

  /** Stub the settings + catalog APIs; PUT /settings is captured for asserts. */
  function stub(settings: Record<string, any>, saved: { body: any }) {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init?: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: modelsSchema };
        else if (u.includes('/api/v1/models/available')) data = { success: true, data: cat };
        else if (u.includes('/api/v1/settings') && init?.method === 'PUT') { saved.body = JSON.parse(init.body); data = { success: true }; }
        else if (u.includes('/api/v1/settings')) data = { success: true, data: settings, allowedProviders: ['p1', 'p2'] };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
  }

  const fill = (label: string, value: string) =>
    cy.contains('.modal-model-def .field-label', label).parent().find('input').first().clear().type(value);

  it('marks custom models and only offers remove for them', () => {
    stub({ customModels: [{ provider: 'p1', id: 'local-1', name: 'Local One' }] }, { body: null });
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    // A custom model renders even though pi has not reported it (yet)
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 3);
    cy.contains('.models-table tbody tr', 'Local One').find('.models-row-badge').should('have.text', 'custom');
    cy.contains('.models-table tbody tr', 'Local One').find('.models-row-remove').should('exist');
    cy.contains('.models-table tbody tr', 'Model One').find('.models-row-remove').should('not.exist');
    cy.get('.models-row-edit').should('have.length', 3);
  });

  it('adds a custom model through the dialog and saves it', () => {
    const saved = { body: null as any };
    stub({ enabledModels: ['p1/m1'] }, saved);
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 2);
    cy.get('.models-add-btn').click();
    cy.get('.modal-model-def').should('exist');
    fill('Model id', 'gpt-6.3-astra');
    fill('Name', 'GPT-6.3 Astra');
    fill('Context window (tokens)', '1050000');
    fill('Max output tokens', '128000');
    fill('Cost per Mtok (input / output)', '8');
    cy.get('.modal-model-def .btn-primary').click();
    cy.get('.modal-model-def').should('not.exist');
    // The new row is shown right away (pi only sees it after the restart)
    cy.contains('.models-table tbody tr', 'GPT-6.3 Astra').should('exist');
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(saved.body.customModels).to.deep.eq([{
        provider: 'p1', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra',
        contextWindow: 1050000, maxTokens: 128000, costInput: 8,
      }]);
    });
  });

  it('edits a pi model into an override and removes a custom one', () => {
    const saved = { body: null as any };
    stub({ enabledModels: ['p1/m1'], customModels: [{ provider: 'p2', id: 'local-1', name: 'Local One' }] }, saved);
    cy.mount(<MemoryRouter initialEntries={['/session/s1/settings?section=models']}><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.models-table tbody tr', { timeout: 10000 }).should('have.length', 3);
    // Edit the pi-reported model: values left empty stay pi's
    cy.contains('.models-table tbody tr', 'Model One').find('.models-row-edit').click();
    cy.get('.modal-model-def').should('exist');
    fill('Context window (tokens)', '400000');
    cy.get('.modal-model-def .btn-primary').click();
    cy.contains('.models-table tbody tr', 'Model One').find('.models-row-badge').should('have.text', 'edited');
    // Remove the custom one
    cy.contains('.models-table tbody tr', 'Local One').find('.models-row-remove').click();
    cy.contains('.models-table tbody tr', 'Local One').should('not.exist');
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(saved.body.modelOverrides).to.deep.eq({ 'p1/m1': { contextWindow: 400000 } });
      expect(saved.body.customModels).to.deep.eq([]);
      expect(saved.body.enabledModels).to.deep.eq(['p1/m1']);
    });
  });
});

describe('SettingsCard codemode/mcp (pi 1.0)', () => {
  const toolSchema = [
    { id: 'chat', label: 'Chat', fields: [
      { key: 'codemode', label: 'Codemode scripting', type: 'toggle' as const, description: 'Enable pi codemode' },
      { key: 'mcpServers', label: 'MCP servers', type: 'mcpServers' as const, description: 'MCP servers' },
    ]},
  ];
  const savedBodyHolder: { body: any } = { body: null };

  function stub(settings: Record<string, any>, capture: boolean) {
    cy.window({ log: false }).then((win) => {
      win.fetch = (input: any, init: any) => {
        const u = String(input);
        let data: any = { success: true };
        if (u.includes('/api/v1/settings/schema')) data = { success: true, data: [...toolSchema, ...backendSections] };
        else if (u.includes('/api/v1/settings') && init?.method === 'PUT') {
          if (capture) savedBodyHolder.body = JSON.parse(init.body);
          data = { success: true };
        }
        else if (u.includes('/api/v1/settings')) data = { success: true, data: settings };
        else if (u.includes('/api/v1/extensions/packages')) data = { success: true, data: { available: [] } };
        return Promise.resolve({ json: () => Promise.resolve(data) } as any);
      };
    });
  }

  it('shows servers in a table and saves edits made in the modal', () => {
    stub({ codemode: true, mcpServers: { fs: { command: 'npx', args: ['-y', 'pkg'], exposure: 'codemode' } } }, true);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.mcp-table tbody tr').should('have.length', 1);
    cy.get('.mcp-server-name').should('contain', 'fs');
    cy.get('.mcp-edit').click();
    cy.get('.modal-mcp .mcp-command').should('have.value', 'npx');
    cy.get('.modal-mcp .mcp-args').should('have.value', '-y, pkg');
    cy.get('.modal-mcp .mcp-exposure').select('deferred');
    cy.contains('.modal-mcp button', 'Save server').click();
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(savedBodyHolder.body.codemode).to.eq(true);
      expect(savedBodyHolder.body.mcpServers.fs).to.deep.eq({ command: 'npx', args: ['-y', 'pkg'], exposure: 'deferred' });
    });
  });

  it('edits server fields in a stable modal draft', () => {
    stub({ codemode: false, mcpServers: { fs: { command: 'npx', exposure: 'codemode' } } }, false);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.mcp-edit').click();
    cy.get('.modal-mcp .mcp-name').clear().type('fs-v2');
    cy.focused().should('have.class', 'mcp-name');
    cy.get('.modal-mcp .mcp-command').clear().type('node server.js');
    cy.get('.modal-mcp .mcp-name').should('have.value', 'fs-v2');
    cy.contains('.modal-mcp button', 'Save server').click();
    cy.get('.mcp-server-name').should('contain', 'fs-v2');
  });

  it('accepts multiline HTTP headers in the edit modal', () => {
    stub({ codemode: false, mcpServers: { remote: { url: 'https://example.com/mcp', headers: {} } } }, true);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.mcp-edit').click();
    cy.get('.mcp-headers-editor').type('Authorization: Bearer token{enter}X-API-Key: key');
    cy.get('.mcp-headers-editor').should('have.value', 'Authorization: Bearer token\nX-API-Key: key');
    cy.contains('.modal-mcp button', 'Save server').click();
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(savedBodyHolder.body.mcpServers.remote.headers).to.deep.eq({
        Authorization: 'Bearer token',
        'X-API-Key': 'key',
      });
    });
  });

  it('saves hidden tool patterns as toolExposure and keeps non-hidden overrides', () => {
    stub({ codemode: false, mcpServers: { github: {
      command: 'npx',
      exposure: 'deferred',
      toolExposure: { 'delete_*': 'hidden', search_code: 'direct' },
    } } }, true);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.contains('.mcp-table tbody td', '1 hidden').should('exist');
    cy.get('.mcp-edit').click();
    cy.get('.modal-mcp .mcp-hidden-tools').should('have.value', 'delete_*');
    cy.get('.modal-mcp .mcp-hidden-tools').type('{enter}list_secrets');
    cy.contains('.modal-mcp button', 'Save server').click();
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(savedBodyHolder.body.mcpServers.github.toolExposure).to.deep.eq({
        search_code: 'direct',
        'delete_*': 'hidden',
        list_secrets: 'hidden',
      });
    });
  });

  it('drops toolExposure when no pattern is left', () => {
    stub({ codemode: false, mcpServers: { github: { command: 'npx', toolExposure: { drop_me: 'hidden' } } } }, true);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.mcp-edit').click();
    cy.get('.modal-mcp .mcp-hidden-tools').clear();
    cy.contains('.modal-mcp button', 'Save server').click();
    cy.contains('button', 'Save Settings').click();
    cy.wrap(null).should(() => {
      expect(savedBodyHolder.body.mcpServers.github).to.not.have.property('toolExposure');
    });
  });

  it('lists servers sorted by name regardless of save order', () => {
    stub({ codemode: false, mcpServers: {
      zeta: { command: 'z' },
      alpha: { command: 'a' },
      Beta: { command: 'b' },
    } }, false);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.get('.mcp-server-name').then(($els) => {
      expect([...$els].map((el) => el.textContent)).to.deep.eq(['alpha', 'Beta', 'zeta']);
    });
  });

  it('adds servers in the edit modal and removes them from the table', () => {
    stub({ codemode: false, mcpServers: {} }, false);
    cy.mount(<MemoryRouter><SettingsCard sseConnected={true} /></MemoryRouter>);
    cy.contains('button', 'Add MCP Server').click();
    cy.get('.modal-mcp .mcp-name').should('have.value', 'server-1');
    cy.get('.modal-mcp .mcp-command').type('npx');
    cy.get('.modal-mcp .mcp-exposure').select('direct');
    cy.contains('.modal-mcp button', 'Save server').click();
    cy.get('.mcp-table tbody tr').should('have.length', 1);
    cy.get('.mcp-table tbody tr').should('contain', 'server-1').and('contain', 'direct');
    cy.get('.mcp-remove').click();
    cy.get('.mcp-table').should('not.exist');
    cy.contains('No MCP servers configured.').should('be.visible');
  });
});
