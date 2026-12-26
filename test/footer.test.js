import { expect, it } from 'bun:test';
import { withoutStrip } from '../src/server/footer.js';

it('drops the strip of badges and launch directories, keeps the rest of the footer', () => {
  const nav = '<nav class="pfs-footer__ring"><a href="/next">Next</a></nav>';
  const copy = '<p class="pfs-footer__copy">Profullstack</p>';
  const strip =
    '<nav class="pfs-footer__strip" aria-label="Badges and launch directories"><div><a href="https://a.example">A</a></div></nav>';
  expect(withoutStrip(nav + strip + copy)).toBe(nav + copy);
  expect(withoutStrip(nav + copy)).toBe(nav + copy);
});
