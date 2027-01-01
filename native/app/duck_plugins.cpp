// DuckDB extensions that PondPilot downloads the first time they are needed.
// Every file is pinned to one release, and DuckDB's own signature is checked
// again before any of its code runs. No exceptions cross the FFI.
#include "duck_plugins.h"
#include <duckdb/common/local_file_system.hpp>
#include <duckdb/main/capi/capi_internal.hpp>
#include <duckdb/main/extension/extension_loader.hpp>
#include <duckdb/main/extension/external_extension_provider.hpp>
#include <duckdb/main/extension_helper.hpp>
#include <duckdb/main/extension_manager.hpp>
#include <duckdb/main/settings.hpp>
#include <array>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <archive.h>
#include <archive_entry.h>
#include <zlib.h>

using namespace duckdb;

namespace {
// An archive from another project holds one file that matters, the member.
// An extension of the DuckDB community has no pins. Its address always has the
// newest build, so its size is an estimate, and the signature is what counts.
struct Pin { const char *name; uint64_t bytes; const char *download, *binary, *url = nullptr, *member = nullptr; };
#ifdef _WIN32
constexpr const char *program = "prqlc.exe", *driver = "libadbc_driver_snowflake.dll";
#elif defined(__APPLE__)
constexpr const char *program = "prqlc", *driver = "libadbc_driver_snowflake.dylib";
#else
constexpr const char *program = "prqlc", *driver = "libadbc_driver_snowflake.so";
#endif
constexpr Pin pins[] = {
#include "plugins.inc"
};

const Pin *find(const char *name) {
    for (const auto &pin : pins) if (!std::strcmp(pin.name, name)) return &pin;
    return nullptr;
}

// FIPS 180-4. DuckDB links its own copy, but doesn't export it.
class Sha256 {
    std::array<uint32_t, 8> h{0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    std::array<uint8_t, 64> block{};
    uint64_t length = 0;

    static uint32_t turn(uint32_t x, int n) { return x >> n | x << (32 - n); }
    void mix() {
        static constexpr uint32_t k[64] = {
            0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
            0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
            0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
            0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
            0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
            0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
            0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
            0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
        };
        uint32_t w[64];
        for (int i = 0; i < 16; i++)
            w[i] = uint32_t(block[i * 4]) << 24 | uint32_t(block[i * 4 + 1]) << 16 | uint32_t(block[i * 4 + 2]) << 8 | block[i * 4 + 3];
        for (int i = 16; i < 64; i++)
            w[i] = w[i - 16] + w[i - 7] + (turn(w[i - 15], 7) ^ turn(w[i - 15], 18) ^ w[i - 15] >> 3) +
                   (turn(w[i - 2], 17) ^ turn(w[i - 2], 19) ^ w[i - 2] >> 10);
        auto s = h;
        for (int i = 0; i < 64; i++) {
            const uint32_t a = s[7] + (turn(s[4], 6) ^ turn(s[4], 11) ^ turn(s[4], 25)) + ((s[4] & s[5]) ^ (~s[4] & s[6])) + k[i] + w[i];
            const uint32_t b = (turn(s[0], 2) ^ turn(s[0], 13) ^ turn(s[0], 22)) + ((s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]));
            s = {a + b, s[0], s[1], s[2], s[3] + a, s[4], s[5], s[6]};
        }
        for (int i = 0; i < 8; i++) h[i] += s[i];
    }

public:
    void add(const uint8_t *data, size_t size) {
        while (size) {
            const size_t at = length % 64, n = std::min(size, 64 - at);
            std::memcpy(block.data() + at, data, n);
            length += n;
            data += n;
            size -= n;
            if (length % 64 == 0) mix();
        }
    }
    bool matches(const char *hex) {
        const uint64_t bits = length * 8;
        const uint8_t one = 0x80, zero = 0;
        add(&one, 1);
        while (length % 64 != 56) add(&zero, 1);
        uint8_t size[8];
        for (int i = 0; i < 8; i++) size[i] = uint8_t(bits >> (56 - i * 8));
        add(size, 8);
        char text[65];
        for (int i = 0; i < 8; i++) std::snprintf(text + i * 8, 9, "%08x", h[i]);
        return !std::strcmp(text, hex);
    }
};

class ExternalAccess {
    DBConfig *config;
    static void set(DBConfig &config, bool allowed) {
        config.user_settings.SetUserSetting(EnableExternalAccessSetting::SettingIndex, Value::BOOLEAN(allowed));
    }
public:
    ExternalAccess(DBConfig &config, bool allow) : config(allow ? &config : nullptr) { if (allow) set(config, true); }
    ~ExternalAccess() { if (config) set(*config, false); }
};

using File = std::unique_ptr<FILE, int (*)(FILE *)>;
}

uint64_t pond_plugin_download_bytes(const char *name) {
    const auto pin = find(name);
    return pin ? pin->bytes : 0;
}

const char *pond_plugin_url(const char *name) {
    const auto pin = find(name);
    return pin ? pin->url : nullptr;
}

bool pond_plugin_community(const char *name) {
    const auto pin = find(name);
    return pin && !pin->download;
}

// Take only that file out of the archive, whatever else is in there.
static bool unpack_member(const char *archive, const char *member, FILE *out, Sha256 &plain) {
    std::unique_ptr<struct archive, int (*)(struct archive *)> in(archive_read_new(), archive_read_free);
    archive_read_support_filter_gzip(in.get());
    archive_read_support_format_tar(in.get());
    archive_read_support_format_zip(in.get());
    std::unique_ptr<FILE, int (*)(FILE *)> file(std::fopen(archive, "rb"), std::fclose);
    if (!file || archive_read_open_FILE(in.get(), file.get()) != ARCHIVE_OK) return false;
    archive_entry *entry;
    while (archive_read_next_header(in.get(), &entry) == ARCHIVE_OK) {
        const char *path = archive_entry_pathname(entry);
        if (!path) continue;
        if (!std::strncmp(path, "./", 2)) path += 2;
        if (std::strcmp(path, member)) continue;
        std::array<uint8_t, 65536> buffer;
        la_ssize_t n;
        while ((n = archive_read_data(in.get(), buffer.data(), buffer.size())) > 0) {
            plain.add(buffer.data(), size_t(n));
            if (std::fwrite(buffer.data(), 1, size_t(n), out) != size_t(n)) return false;
        }
        return n == 0;
    }
    return false;
}

// Unpack a finished download next to its destination. Nothing appears under
// the final name until both the archive and its contents match their pins.
bool pond_plugin_unpack(const char *name, const char *archive, const char *staged) {
    const auto pin = find(name);
    if (!pin) return false;
    try {
        std::array<uint8_t, 65536> buffer;
        Sha256 packed, plain;
        {
            File in(std::fopen(archive, "rb"), std::fclose);
            if (!in) return false;
            while (const size_t n = std::fread(buffer.data(), 1, buffer.size(), in.get())) packed.add(buffer.data(), n);
            if (std::ferror(in.get()) || (pin->download && !packed.matches(pin->download))) return false;
        }
        File out(std::fopen(staged, "wb"), std::fclose);
        if (!out) return false;
        if (pin->url) return unpack_member(archive, pin->member, out.get(), plain) && !std::fflush(out.get()) && plain.matches(pin->binary);
        std::unique_ptr<gzFile_s, int (*)(gzFile)> in(gzopen(archive, "rb"), gzclose);
        if (!in) return false;
        int n;
        while ((n = gzread(in.get(), buffer.data(), unsigned(buffer.size()))) > 0) {
            plain.add(buffer.data(), size_t(n));
            if (std::fwrite(buffer.data(), 1, size_t(n), out.get()) != size_t(n)) return false;
        }
        return n == 0 && !std::fflush(out.get()) && (!pin->binary || plain.matches(pin->binary));
    } catch (...) {
        return false;
    }
}

// The locked configuration refuses LOAD, so a query can never bring in code.
// This follows DuckDB's own loader for one file that the application chose.
// A file that is ours comes with the application and has its signature. It has
// neither the one of DuckDB nor the description that DuckDB puts at the end.
static bool load(duckdb_connection conn, const char *name, const char *path, bool nested, bool ours,
                 char *error, size_t size) {
    try {
        auto &db = *reinterpret_cast<Connection *>(conn)->context->db;
        string version;
        if (!ours) {
            LocalFileSystem files;
            auto file = files.OpenFile(path, FileFlags::FILE_FLAGS_READ);
            auto metadata = ExtensionHelper::ParseExtensionMetaData(*file);
            const auto mismatch = metadata.GetInvalidMetadataError();
            if (!mismatch.empty()) throw InvalidInputException(mismatch);
            if (!metadata.AppearsValid() || metadata.abi_type != ExtensionABIType::CPP ||
                !ExtensionHelper::CheckExtensionSignature(db, *file, metadata, pond_plugin_community(name)
                    ? ExtensionRepositoryType::COMMUNITY : ExtensionRepositoryType::CORE, string()))
                throw InvalidInputException("The extension is not signed by DuckDB.");
            version = metadata.extension_version;
        }
        ExtensionLoadOptions options;
        options.extension_name = name;
        auto load = ExtensionManager::Get(db).BeginLoad(options);
        if (!load) return true;
        try {
            auto &provider = db.config.GetExternalExtensionProvider();
            const auto library = provider.OpenLibrary(path, name);
            using Start = void (*)(ExtensionLoader &);
            const auto start = reinterpret_cast<Start>(provider.TryLoadFunction(library, string(name) + "_duckdb_cpp_init"));
            const auto start_c = start || !ours ? nullptr : reinterpret_cast<ext_init_c_api_v2_fun_t>(
                provider.TryLoadFunction(library, string(name) + "_init_c_api_v2"));
            if (!start && !start_c) throw InvalidInputException("The extension has no entry point.");
            if (start) {
                ExtensionLoader loader(*load);
                ExternalAccess access(db.config, nested && !Settings::Get<EnableExternalAccessSetting>(db));
                start(loader);
            } else {
                ExtensionInitResult about;
                about.filename = path;
                about.filebase = name;
                about.abi_type = ExtensionABIType::C_STRUCT_UNSTABLE;
                about.lib_hdl = library;
                db.InvokeExtensionEntrypointV2(about, name, start_c, nullptr, false);
            }
            ExtensionInstallInfo info;
            info.mode = ExtensionInstallMode::NOT_INSTALLED;
            info.full_path = path;
            info.version = version;
            load->FinishLoad(info, path);
        } catch (const std::exception &e) {
            load->LoadFail(ErrorData(e));
            throw;
        }
        return true;
    } catch (const std::exception &e) {
        std::snprintf(error, size, "%s", ErrorData(e).RawMessage().c_str());
    } catch (...) {
        std::snprintf(error, size, "Could not load the extension.");
    }
    return false;
}

bool pond_plugin_load(duckdb_connection conn, const char *name, const char *path, bool nested,
                      char *error, size_t size) {
    return load(conn, name, path, nested, false, error, size);
}

bool pond_plugin_load_ours(duckdb_connection conn, const char *name, const char *path, char *error, size_t size) {
    return load(conn, name, path, false, true, error, size);
}
