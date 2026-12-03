import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';

import {Field} from '../src/portal/ui/form';

// Audit UI-02: the label's `for`, the control's `id`, `aria-describedby` and `aria-invalid` line up,
// even when `form.field(name)` names the control `f-<name>` inside a Field with another id.
const render = (props: {id: string; hint?: string; error?: string}, control: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(Field, {label: 'Current password', ...props, children: createElement('input', control)}));

describe('Field wires its control', () => {
  it('gives the control the Field id the label points at', () => {
    const html = render({id: 'f-deletePassword'}, {id: 'f-password', name: 'password'});
    expect(html).toContain('for="f-deletePassword"');
    expect(html).toContain('id="f-deletePassword"');
    expect(html).not.toContain('f-password');
    expect(html).not.toContain('aria-describedby');
  });

  it('points at the hint only when one is shown', () => {
    const html = render({id: 'f-name', hint: 'Shown to employers.'}, {id: 'f-name'});
    expect(html).toContain('aria-describedby="f-name-hint"');
    expect(html).toContain('id="f-name-hint"');
  });

  it('points at the error and marks the control invalid', () => {
    const html = render({id: 'f-deleteConfirm', hint: 'Type DELETE.', error: 'Type DELETE to confirm.'}, {id: 'f-confirm', 'aria-describedby': 'f-confirm-error f-confirm-checks'});
    expect(html).toContain('aria-describedby="f-deleteConfirm-error f-confirm-checks"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('id="f-deleteConfirm-error"');
  });

  it('leaves a wrapper without an id alone', () => {
    const html = renderToStaticMarkup(createElement(Field, {label: 'Logo', id: 'f-logo', children: createElement('div', {className: 'wrap'})}));
    expect(html).toContain('<div class="wrap"></div>');
  });
});
