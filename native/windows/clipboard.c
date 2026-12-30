#include "pond_windows_desktop.h"
#include <objbase.h>
#include <wincodec.h>
#include <string.h>

static HGLOBAL clipboard_bytes(const uint8_t *data, size_t length, bool terminate) {
    HGLOBAL bytes = GlobalAlloc(GMEM_MOVEABLE, length + terminate);
    uint8_t *dest = bytes ? GlobalLock(bytes) : NULL;
    if (!dest) {
        if (bytes) GlobalFree(bytes);
        return NULL;
    }
    memcpy(dest, data, length);
    if (terminate) dest[length] = 0;
    GlobalUnlock(bytes);
    return bytes;
}

// EmptyClipboard with a NULL owner makes SetClipboardData fail. Use the
// active Blood window and transfer only handles that the clipboard accepts.
static bool publish(UINT format, HGLOBAL bytes, UINT fallback, HGLOBAL other) {
    HWND owner = GetActiveWindow();
    bool ok = false;
    if (bytes && other && format && owner && OpenClipboard(owner)) {
        if (EmptyClipboard()) {
            if (SetClipboardData(format, bytes)) bytes = NULL;
            if (SetClipboardData(fallback, other)) other = NULL;
            ok = !bytes && !other;
        }
        CloseClipboard();
    }
    if (bytes) GlobalFree(bytes);
    if (other) GlobalFree(other);
    return ok;
}

// CF_UNICODETEXT uses UTF-16 and CRLF. Add CRs in place, walking backwards
// so that expansion never overwrites unprocessed code units.
static HGLOBAL clipboard_text(const uint8_t *text, int length) {
    int units = length ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, length, NULL, 0) : 0;
    if (!units && length) return NULL;
    int size = units;
    for (int i = 0; i < length; ++i) if (text[i] == '\n' && (!i || text[i - 1] != '\r')) ++size;
    HGLOBAL bytes = GlobalAlloc(GMEM_MOVEABLE, (size + 1) * sizeof(WCHAR));
    WCHAR *wide = bytes ? GlobalLock(bytes) : NULL;
    if (!wide || (length && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, length, wide, units))) {
        if (wide) GlobalUnlock(bytes);
        if (bytes) GlobalFree(bytes);
        return NULL;
    }
    wide[size] = 0;
    while (units) {
        WCHAR unit = wide[--units];
        wide[--size] = unit;
        if (unit == L'\n' && (!units || wide[units - 1] != L'\r')) wide[--size] = L'\r';
    }
    GlobalUnlock(bytes);
    return bytes;
}

// The editor already computed CF_HTML byte offsets in UTF-8. Preserve every
// byte, including CRLF in the header, and append the required terminator.
bool pond_desktop_copy_html(const uint8_t *html, uint64_t length, const uint8_t *plain, uint64_t plain_len) {
    if (!html || !length || length > 128 * 1024 * 1024 || memchr(html, 0, (size_t)length) ||
        plain_len > 128 * 1024 * 1024 || (plain_len && (!plain || memchr(plain, 0, (size_t)plain_len)))) return false;
    return publish(RegisterClipboardFormatW(L"HTML Format"), clipboard_bytes(html, (size_t)length, true),
                   CF_UNICODETEXT, clipboard_text(plain, (int)plain_len));
}

// WIC decodes the bundled renderer's PNG for programs that only understand
// CF_DIB. Preserve the original bytes for consumers that support "PNG".
static HGLOBAL bitmap(const uint8_t *png, DWORD length) {
    IWICImagingFactory *factory = NULL;
    IWICStream *stream = NULL;
    IWICBitmapDecoder *decoder = NULL;
    IWICBitmapFrameDecode *frame = NULL;
    IWICBitmapSource *pixels = NULL;
    HGLOBAL data = NULL;
    UINT width, height;
    if (FAILED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER,
                                 &IID_IWICImagingFactory, (void **)&factory)) ||
        FAILED(IWICImagingFactory_CreateStream(factory, &stream)) ||
        FAILED(IWICStream_InitializeFromMemory(stream, (BYTE *)png, length)) ||
        FAILED(IWICImagingFactory_CreateDecoderFromStream(factory, (IStream *)stream, NULL,
                                                          WICDecodeMetadataCacheOnLoad, &decoder)) ||
        FAILED(IWICBitmapDecoder_GetFrame(decoder, 0, &frame)) ||
        FAILED(IWICBitmapFrameDecode_GetSize(frame, &width, &height)) || !width || !height ||
        (uint64_t)width * height > 32 * 1024 * 1024 ||
        FAILED(WICConvertBitmapSource(&GUID_WICPixelFormat32bppBGRA, (IWICBitmapSource *)frame, &pixels)))
        goto done;
    UINT bytes = width * height * 4;
    data = GlobalAlloc(GMEM_MOVEABLE, sizeof(BITMAPINFOHEADER) + bytes);
    if (!data) goto done;
    BITMAPINFOHEADER *header = GlobalLock(data);
    if (!header) {
        GlobalFree(data);
        data = NULL;
        goto done;
    }
    *header = (BITMAPINFOHEADER){
        .biSize = sizeof(*header), .biWidth = (LONG)width, .biHeight = -(LONG)height,
        .biPlanes = 1, .biBitCount = 32, .biCompression = BI_RGB, .biSizeImage = bytes
    };
    HRESULT hr = IWICBitmapSource_CopyPixels(pixels, NULL, width * 4, bytes, (BYTE *)(header + 1));
    GlobalUnlock(data);
    if (FAILED(hr)) {
        GlobalFree(data);
        data = NULL;
    }
done:
    if (pixels) IWICBitmapSource_Release(pixels);
    if (frame) IWICBitmapFrameDecode_Release(frame);
    if (decoder) IWICBitmapDecoder_Release(decoder);
    if (stream) IWICStream_Release(stream);
    if (factory) IWICImagingFactory_Release(factory);
    return data;
}

bool pond_desktop_copy_png(const uint8_t *png, uint64_t length) {
    if (!png || length < 33 || length > 128 * 1024 * 1024 || memcmp(png, "\x89PNG\r\n\x1a\n", 8))
        return false;
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (FAILED(hr)) return false;
    HGLOBAL dib = bitmap(png, (DWORD)length);
    CoUninitialize();
    if (!dib) return false;
    return publish(RegisterClipboardFormatW(L"PNG"), clipboard_bytes(png, (size_t)length, false), CF_DIB, dib);
}
