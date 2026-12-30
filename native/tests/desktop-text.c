// Inspect the pinned renderer as well as its public width and atlas APIs.
// A tofu box has both pixels and a width, so counting glyphs alone is insufficient.
#include "pond/text_linux.c"
#include <assert.h>

static const uint8_t sample[] = "A◧▦↗⇄◇▾⌄↻○◎◦☐☑✓⌘↕←↑→↓│中文価格한글B";

static void check_bitmap(const uint8_t *atlas, const GlyphInst *inst, FT_Face ft, FT_UInt gid, float pen) {
    FT_Vector delta = { (FT_Pos)(floorf((pen - floorf(pen)) * 4) * 16), 0 };
    FT_Set_Transform(ft, NULL, &delta);
    assert(!FT_Load_Glyph(ft, gid, FT_LOAD_DEFAULT | FT_LOAD_TARGET_LIGHT));
    assert(!FT_Render_Glyph(ft->glyph, FT_RENDER_MODE_NORMAL));
    FT_Set_Transform(ft, NULL, NULL);
    const FT_Bitmap *bm = &ft->glyph->bitmap;
    assert(bm->width && bm->rows && bm->pixel_mode == FT_PIXEL_MODE_GRAY);
    assert(inst->size[0] == bm->width && inst->size[1] == bm->rows);
    unsigned x = inst->uv_pos[0] * UI_ATLAS_DIM;
    unsigned y = inst->uv_pos[1] * UI_ATLAS_DIM;
    assert(x + bm->width <= UI_ATLAS_DIM && y + bm->rows <= UI_ATLAS_DIM);
    assert(inst->pos[0] == floorf(pen) + ft->glyph->bitmap_left);
    bool ink = false;
    for (unsigned row = 0; row < bm->rows; row++) {
        const uint8_t *actual = atlas + (y + row) * UI_ATLAS_DIM + x;
        const uint8_t *expected = bm->buffer + (bm->pitch < 0 ? bm->rows - row - 1 : row) * abs(bm->pitch);
        assert(!memcmp(actual, expected, bm->width));
        for (unsigned col = 0; col < bm->width; col++) ink |= actual[col] != 0;
    }
    assert(ink);
}

static void check_run(UiText *t, uint8_t face, float size, const uint8_t *family) {
    uint32_t len = sizeof(sample) - 1, count = 0;
    TextRun run = { .rect = {0, 0, 1200, 24}, .byte_len = len, .size_milli = (uint16_t)(size * 16), .face = face };
    run.rgba[3] = 255;
    ui_text_begin_frame(t);
    GlyphInst glyphs[64];
    ClipRect clip;
    uint32_t emitted = ui_text_shape(t, &run, 1, sample, len, false, glyphs, 0, 64, &clip, &count, 1, 0);
    assert(count == 1);
    SizedFont *fb = get_font(t, FALLBACK_SLOT, run.size_milli);
    SizedFont *primary = get_font(t, face, run.size_milli);
    assert(primary && fb);
    const Shaped *shaped;
    float width;
    uint32_t n = shape(t, primary, fb, sample, len, &width, &shaped);
    assert(n > 0 && n <= 64);
    uint32_t at = 0, system = 0;
    float pen = 0;
    for (unsigned i = 0; i < n; i++) {
        const Shaped *g = &shaped[i];
        assert(g->cluster == at);
        uint32_t cp = ui_utf8_scalar_at(sample, len, at);
        if (!g->gid) fprintf(stderr, "Missing U+%04X. Install the Noto Sans Mono, Symbols 2, Math and CJK fonts.\n", cp);
        assert(g->gid && g->adv > 0 && i < emitted);
        FT_Face ft = g->source ? fb->ft : primary->ft;
        if (g->source >= 2) {
            ft = pond_fallback_face(&t->system_fonts, t->ft, g->source, (uint16_t)primary->key);
            system++;
        }
        assert(ft && FT_Get_Char_Index(ft, cp) == g->gid);
        check_bitmap(ui_text_atlas(t), &glyphs[i], ft, g->gid, pen + g->dx);
        pen += g->adv;
        do { at++; } while (at < len && (sample[at] & 0xc0u) == 0x80u);
        // Blood's Linux field selection uses the width of each UTF-8 prefix.
        size_t family_len = family ? strlen((const char *)family) : 0;
        float measured = ui_text_measure(t, t->scale, sample, at, size, face, family, family_len);
        assert(fabsf(measured * t->scale - pen) < 0.001f);
    }
    assert(at == len && emitted == n && pen == width && system > 0);
}

int main(void) {
    UiText *text = ui_text_create(1);
    assert(text);
    const uint8_t *mono = (const uint8_t *)text->faces[UI_FACE_MONO].path;
    assert(ui_text_register_face(text, UI_FACE_USER, mono, strlen((const char *)mono), 0));
    check_run(text, 0, 14, NULL);
    check_run(text, UI_FACE_USER, 13.5f, mono);
    // Reuse a cached shape after both primary sized-font caches have turned over.
    for (unsigned i = 0; i < FONT_CACHE + 1; i++) {
        assert(get_font(text, 0, 16 * (32 + i)));
        assert(ui_text_measure(text, 1, sample, sizeof(sample) - 1, 32 + i, 0, NULL, 0) > 0);
    }
    check_run(text, 0, 14, NULL);
    ui_text_set_scale(text, 1.25f);
    check_run(text, 2, 12.5f, NULL);
    check_run(text, UI_FACE_USER, 14, mono);
    ui_text_destroy(text);
    puts("Symbol and CJK glyphs, atlas pixels, prefix widths, cache turnover and scaling passed");
}
