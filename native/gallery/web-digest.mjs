// Use the same web source roots as the parity inventory. Include the fixture
// driver so a changed interaction cannot silently reuse a previous trace.
import { digest, snapshot, webPaths } from '../tests/coverage/source.mjs';

export function webDigest() {
  const paths = [
    'reference.mjs',
    'web-browser.mjs',
    'web-frame.mjs',
    'web-scenes.mjs',
    'web-digest.mjs',
    'web.json',
  ];
  return digest([
    ...snapshot([
      ...webPaths,
      '.env',
      '.env.int-test-build',
      ...paths.map((file) => 'native/gallery/' + file),
    ]),
  ]);
}

if (import.meta.main) console.log(webDigest());
