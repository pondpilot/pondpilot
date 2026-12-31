#pragma once
#include <stdint.h>
#include <fontconfig/fontconfig.h>
#include <ft2build.h>
#include FT_FREETYPE_H

// Both the renderer and the mutex-protected width measurer own an FT_Library.
// Keep sized faces local to that library. Cached shapes store stable indices
// into the Fontconfig result, never pointers to evictable FreeType objects.
enum { POND_CANDIDATES = 512, POND_OPEN_FACES = 16, POND_CHAR_CACHE = 256 };

typedef struct {
    FT_Face face;
    uint16_t source, px_q4;
} PondFace;

typedef struct {
    uint32_t scalar;
    uint16_t source;
} PondChar;

typedef struct {
    FcFontSet *set;
    FcCharSet *coverage[POND_CANDIDATES];
    PondChar chars[POND_CHAR_CACHE];
    PondFace open[POND_OPEN_FACES];
    unsigned count, next;
    bool queried;
} PondFallback;

// 0 denotes the run's own HarfBuzz font, 1 Blood's regular fallback.
// Sources 2 and up name system fonts, including the face index inside a TTC.
typedef struct {
    FT_UInt gid;
    float advance;
    uint16_t source;
} PondGlyph;

static inline void pond_fallback_close(PondFallback *fonts) {
    for (unsigned i = 0; i < POND_OPEN_FACES; i++)
        if (fonts->open[i].face) FT_Done_Face(fonts->open[i].face);
    if (fonts->set) FcFontSetDestroy(fonts->set);
}

// Ask for the system's ordered, coverage-trimmed list once on the first
// missing glyph. The R8 atlas cannot display bitmap-only color strikes.
static inline void pond_fallback_query(PondFallback *fonts) {
    fonts->queried = true;
    FcPattern *request = FcPatternCreate();
    if (!request) return;
    FcPatternAddString(request, FC_FAMILY, (const FcChar8 *)"sans-serif");
    FcPatternAddInteger(request, FC_WEIGHT, FC_WEIGHT_REGULAR);
    FcPatternAddBool(request, FC_OUTLINE, FcTrue);
    FcPatternAddBool(request, FC_SCALABLE, FcTrue);
    FcConfigSubstitute(NULL, request, FcMatchPattern);
    FcDefaultSubstitute(request);
    FcResult result;
    fonts->set = FcFontSort(NULL, request, FcTrue, NULL, &result);
    FcPatternDestroy(request);
    if (!fonts->set) return;
    fonts->count = (unsigned)fonts->set->nfont;
    if (fonts->count > POND_CANDIDATES) fonts->count = POND_CANDIDATES;
    for (unsigned i = 0; i < fonts->count; i++) {
        FcPattern *p = fonts->set->fonts[i];
        FcBool outline;
        if (FcPatternGetBool(p, FC_OUTLINE, 0, &outline) == FcResultMatch && outline)
            FcPatternGetCharSet(p, FC_CHARSET, 0, &fonts->coverage[i]);
    }
}

static inline FT_Face pond_fallback_face(PondFallback *fonts, FT_Library ft, uint16_t source, uint16_t px_q4) {
    if (source < 2 || source - 2u >= fonts->count) return NULL;
    PondFace *slot = NULL;
    for (unsigned i = 0; i < POND_OPEN_FACES; i++) {
        if (fonts->open[i].source == source) {
            slot = &fonts->open[i];
            break;
        }
    }
    if (!slot) {
        FcPattern *p = fonts->set->fonts[source - 2u];
        FcChar8 *file = NULL;
        int index = 0;
        FT_Face face;
        if (FcPatternGetString(p, FC_FILE, 0, &file) != FcResultMatch || !file) return NULL;
        FcPatternGetInteger(p, FC_INDEX, 0, &index);
        if (FT_New_Face(ft, (const char *)file, index, &face)) return NULL;
        slot = &fonts->open[fonts->next++ % POND_OPEN_FACES];
        if (slot->face) FT_Done_Face(slot->face);
        *slot = (PondFace){ .face = face, .source = source };
    }
    if (slot->px_q4 != px_q4) {
        if (FT_Set_Char_Size(slot->face, 0, (FT_F26Dot6)px_q4 * 16, 72, 72)) return NULL;
        slot->px_q4 = px_q4;
    }
    return slot->face;
}

static inline PondGlyph pond_fallback_glyph(FT_Face face, uint16_t source, uint32_t scalar) {
    FT_UInt gid = face ? FT_Get_Char_Index(face, scalar) : 0;
    if (!gid || FT_Load_Glyph(face, gid, FT_LOAD_DEFAULT | FT_LOAD_TARGET_LIGHT)) return (PondGlyph){0};
    return (PondGlyph){ gid, (float)face->glyph->advance.x / 64.0f, source };
}

static inline PondGlyph pond_fallback_find(PondFallback *fonts, FT_Library ft, FT_Face regular,
                                           uint16_t px_q4, uint32_t scalar) {
    PondGlyph glyph = pond_fallback_glyph(regular, 1, scalar);
    if (glyph.gid || !scalar) return glyph;
    if (!fonts->queried) pond_fallback_query(fonts);
    PondChar *hit = &fonts->chars[scalar % POND_CHAR_CACHE];
    if (hit->scalar == scalar) {
        if (!hit->source) return glyph;
        FT_Face face = pond_fallback_face(fonts, ft, hit->source, px_q4);
        glyph = pond_fallback_glyph(face, hit->source, scalar);
        if (glyph.gid) return glyph;
    }
    for (unsigned i = 0; i < fonts->count; i++) {
        if (!fonts->coverage[i] || !FcCharSetHasChar(fonts->coverage[i], scalar)) continue;
        uint16_t source = (uint16_t)(i + 2);
        FT_Face face = pond_fallback_face(fonts, ft, source, px_q4);
        glyph = pond_fallback_glyph(face, source, scalar);
        if (glyph.gid) break;
    }
    *hit = (PondChar){ scalar, glyph.source };
    return glyph;
}
