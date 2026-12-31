// Wait for consecutive identical full frames. This includes React Flow layout, Recharts'
// JS-driven paths, Monaco sizing and portal animations, which don't share a CSS duration.
export async function stableFrame(page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => globalThis.document.fonts.ready);
  let previous;
  for (let attempt = 0; attempt < 50; attempt++) {
    await page.evaluate(() => {
      const frame = globalThis.requestAnimationFrame;
      return new Promise((done) => frame(() => frame(done)));
    });
    const png = await page.screenshot({ scale: 'css', animations: 'disabled', caret: 'hide' });
    if (previous?.equals(png)) return png;
    previous = png;
  }
  throw new Error('React frame did not stabilize');
}
