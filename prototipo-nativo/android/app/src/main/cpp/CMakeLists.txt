cmake_minimum_required(VERSION 3.22.1)
project(samnat_android LANGUAGES C CXX)

include(FetchContent)
set(FETCHCONTENT_QUIET OFF)

# FluidSynth is built as a shared LGPL library. This avoids glibc/ALSA/Linux
# audio backends and lets the Android app own the AAudio stream.
set(BUILD_SHARED_LIBS ON CACHE BOOL "Build FluidSynth as a shared library" FORCE)
set(enable-floats ON CACHE BOOL "Use float samples in FluidSynth" FORCE)
set(osal cpp11 CACHE STRING "Use the portable C++ OS abstraction" FORCE)
foreach(option enable-alsa enable-aufile enable-dbus enable-ipv6 enable-jack
        enable-ladspa enable-libsndfile enable-midishare enable-network
        enable-oboe enable-opensles enable-openmp enable-oss enable-dsound
        enable-wasapi enable-waveout enable-winmidi enable-sdl3
        enable-pulseaudio enable-pipewire enable-readline enable-native-dls
        enable-signalsmith)
    set(${option} OFF CACHE BOOL "Not used by SamNat Android" FORCE)
endforeach()
set(enable-threads ON CACHE BOOL "Keep FluidSynth worker threads" FORCE)

FetchContent_Declare(
    fluidsynth
    GIT_REPOSITORY https://github.com/FluidSynth/fluidsynth.git
    GIT_TAG v2.6.0
    GIT_SHALLOW TRUE
    GIT_SUBMODULES gcem
    GIT_SUBMODULES_RECURSE TRUE
    EXCLUDE_FROM_ALL
)
FetchContent_MakeAvailable(fluidsynth)

# FluidSynth's normal polyphony overflow stops the selected voice immediately.
# Preserve its old render voice in the existing overflow-rvoice buffer, release
# it through its SF2 envelope, and reuse the main voice for the incoming note.
# Limit these overlapping release tails to eight voices, matching the app's
# 152 + 8 voice budget; above that point keep the new note and use FluidSynth's
# normal steal path to enforce the ceiling.
set(FLUID_VOICE_SOURCE "${fluidsynth_SOURCE_DIR}/src/synth/fluid_voice.c")
set(FLUID_VOICE_HEADER "${fluidsynth_SOURCE_DIR}/src/synth/fluid_voice.h")
set(FLUID_SYNTH_SOURCE "${fluidsynth_SOURCE_DIR}/src/synth/fluid_synth.c")
file(READ "${FLUID_VOICE_SOURCE}" FLUID_VOICE_CONTENT)
file(READ "${FLUID_VOICE_HEADER}" FLUID_VOICE_HEADER_CONTENT)
file(READ "${FLUID_SYNTH_SOURCE}" FLUID_SYNTH_CONTENT)

string(REPLACE
    "void fluid_voice_release(fluid_voice_t *voice);"
    "void fluid_voice_release(fluid_voice_t *voice);\nint fluid_voice_release_to_overflow(fluid_voice_t *voice);"
    FLUID_VOICE_HEADER_PATCHED "${FLUID_VOICE_HEADER_CONTENT}")
string(REPLACE
    "/*\n * fluid_voice_noteoff\n"
    "int fluid_voice_release_to_overflow(fluid_voice_t *voice)\n{\n    if(!voice->can_access_overflow_rvoice) return FLUID_FAILED;\n    fluid_voice_release(voice);\n    fluid_voice_swap_rvoice(voice);\n    voice->sample = NULL;\n    return FLUID_OK;\n}\n\n/*\n * fluid_voice_noteoff\n"
    FLUID_VOICE_PATCHED "${FLUID_VOICE_CONTENT}")
string(REPLACE
    "    fluid_voice_release(voice);\n\n    return NULL;"
    "    if(synth->active_voice_count < synth->polyphony + 8 &&\n       fluid_voice_release_to_overflow(voice) == FLUID_OK)\n    {\n        return voice;\n    }\n\n    fluid_voice_off(voice);\n    return voice;"
    FLUID_SYNTH_REPATCHED "${FLUID_SYNTH_CONTENT}")
string(REPLACE
    "    fluid_voice_off(voice);\n\n    return voice;"
    "    if(synth->active_voice_count < synth->polyphony + 8 &&\n       fluid_voice_release_to_overflow(voice) == FLUID_OK)\n    {\n        return voice;\n    }\n\n    fluid_voice_off(voice);\n    return voice;"
    FLUID_SYNTH_PATCHED "${FLUID_SYNTH_REPATCHED}")

if(NOT FLUID_VOICE_HEADER_CONTENT STREQUAL FLUID_VOICE_HEADER_PATCHED)
    file(WRITE "${FLUID_VOICE_HEADER}" "${FLUID_VOICE_HEADER_PATCHED}")
endif()
if(NOT FLUID_VOICE_CONTENT STREQUAL FLUID_VOICE_PATCHED)
    file(WRITE "${FLUID_VOICE_SOURCE}" "${FLUID_VOICE_PATCHED}")
endif()
if(NOT FLUID_SYNTH_CONTENT STREQUAL FLUID_SYNTH_PATCHED)
    file(WRITE "${FLUID_SYNTH_SOURCE}" "${FLUID_SYNTH_PATCHED}")
endif()

add_library(samnat_audio SHARED samnat_audio.cpp)
target_compile_features(samnat_audio PRIVATE cxx_std_17)
target_compile_options(samnat_audio PRIVATE -Wall -Wextra -Wno-unused-parameter -O3)
find_library(AAUDIO_LIBRARY aaudio REQUIRED)
find_library(LOG_LIBRARY log REQUIRED)
target_link_libraries(samnat_audio PRIVATE libfluidsynth ${AAUDIO_LIBRARY} ${LOG_LIBRARY})
