cmake_minimum_required(VERSION 3.15)
# The oldest macOS Electron runs on.  Left unset, clang targets the macOS doing
# the build, and the packaged app opened on an older Mac without its kernel.
# Must come before project().  OCC is built the same way (RELEASING.md).
# An existing build directory caches it as empty, hence a plain variable.
if(APPLE AND NOT CMAKE_OSX_DEPLOYMENT_TARGET)
  set(CMAKE_OSX_DEPLOYMENT_TARGET "12.0")
endif()
project(occ_addon CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Resolve node-addon-api include dir at configure time so we don't need
# to hard-code paths.  cmake-js supplies CMAKE_JS_INC (Node.js headers)
# and CMAKE_JS_SRC (win_delay_load_hook.cc on Windows, empty elsewhere).
execute_process(
  COMMAND node -p "require('node-addon-api').include"
  WORKING_DIRECTORY ${CMAKE_SOURCE_DIR}
  OUTPUT_VARIABLE NODE_ADDON_API_DIR
  OUTPUT_STRIP_TRAILING_WHITESPACE
)
# node -p wraps the path in quotes on some platforms; strip them.
string(REPLACE "\"" "" NODE_ADDON_API_DIR "${NODE_ADDON_API_DIR}")

# OpenCASCADE -- our own builds in the home directory first, newest first (the
# x64 one is an Intel Mac's; RELEASING.md), then a Homebrew or system install.
# scripts/afterPack.cjs bundles from the same list, so keep the two in order.
find_package(OpenCASCADE REQUIRED
  HINTS
    "$ENV{HOME}/occ-8.0.2-arm64/lib/cmake/opencascade"
    "$ENV{HOME}/occ-8.0.1-arm64/lib/cmake/opencascade"
    "$ENV{HOME}/occ-8.0-arm64/lib/cmake/opencascade"
    "$ENV{HOME}/occ-arm64/lib/cmake/opencascade"
    "$ENV{HOME}/occ-8.0.2-x64/lib/cmake/opencascade"
    "$ENV{HOME}/occ-8.0.1-x64/lib/cmake/opencascade"
    /opt/homebrew/opt/opencascade/lib/cmake/opencascade
    /usr/local/opt/opencascade/lib/cmake/opencascade
)

# meshoptimizer, vendored at a pinned release (third_party/meshoptimizer/
# VENDORED.md).  Only the translation units the addon uses are compiled.
set(MESHOPT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/third_party/meshoptimizer/src)

# The ops, written once against the engine interface in src/occ_js.h, and
# shared by the N-API module below and the JavaScriptCore host.  Nothing in
# them may include napi.h: the iPad build compiles the same files without
# Node.
set(OCC_LIBS
  TKernel
  TKMath
  TKG2d
  TKG3d
  TKGeomBase
  TKGeomAlgo
  TKBRep
  TKTopAlgo
  TKPrim
  TKBO
  TKBool
  TKOffset
  TKFillet
  TKShHealing
  TKMesh
  TKXSBase
  TKDESTEP
)
add_library(occ_core OBJECT
  src/occ_kernel.cc
  src/occ_select.cc
  src/occ_names.cc
  src/occ_build.cc
  src/occ_modify.cc
  src/occ_pushpull.cc
  src/occ_offset_prism.cc
  src/occ_bevel.cc
  src/occ_bevel_along.cc
  src/occ_bevel_ledge.cc
  src/occ_bevel_jog.cc
  src/occ_bevel_foot.cc
  src/occ_bevel_strip.cc
  src/occ_bevel_thin.cc
  src/occ_bevel_sets.cc
  src/occ_bevel_through.cc
  src/occ_overflow.cc
  src/occ_corner_chamfer.cc
  src/occ_face_end.cc
  src/occ_bevel_past.cc
  src/occ_bevel_rounds.cc
  src/occ_bevel_order.cc
  src/occ_bevel_posts.cc
  src/occ_bevel_parts.cc
  src/occ_bevel_places.cc
  src/occ_bevel_gaps.cc
  src/occ_bevel_swept.cc
  src/occ_bevel_join.cc
  src/occ_bevel_blocks.cc
  src/occ_offset_cells.cc
  src/occ_bevel_check.cc
  src/occ_boolean_check.cc
  src/occ_block_bevel.cc
  src/occ_round.cc
  src/occ_wrap.cc
  src/occ_io.cc
  src/mesh_tools.cpp
  src/mesh_recognize.cpp
  src/mesh_fit.cpp
  src/mesh_freeform.cpp
  src/mesh_rebuild.cpp
  src/mesh_edges.cpp
  ${MESHOPT_DIR}/allocator.cpp
  ${MESHOPT_DIR}/indexgenerator.cpp
  ${MESHOPT_DIR}/simplifier.cpp
)
set_target_properties(occ_core PROPERTIES POSITION_INDEPENDENT_CODE ON)
# OCCT on Unix is built with OCC_CONVERT_SIGNALS: a hardware fault inside OCC
# jumps to the nearest OCC_CATCH_SIGNALS and is rethrown as an exception, and
# with none in scope it prints "*** Abort ***" and EXITS the process.  The
# op table guards every op with one (occ_io.cc#Guarded); the macro is empty
# unless this is defined here too, matching the library.
if(UNIX)
  target_compile_definitions(occ_core PRIVATE OCC_CONVERT_SIGNALS)
endif()
# MSVC: OCC turns a hardware fault into a Standard_Failure on Windows through a
# structured-exception translator, and a C++ catch only sees one under /EHa --
# without it, a fault that merely fails an op on a Mac or Linux would take the
# whole app down here.  /bigobj for the larger translation units, /utf-8 because
# the sources are UTF-8, and NOMINMAX so windows.h leaves std::min/max alone.
if(MSVC)
  target_compile_options(occ_core PRIVATE /EHa /bigobj /utf-8)
  target_compile_definitions(occ_core PRIVATE NOMINMAX _USE_MATH_DEFINES)
endif()
target_include_directories(occ_core PRIVATE
  ${MESHOPT_DIR}
  ${OpenCASCADE_INCLUDE_DIR}
)

# mesh_tools.cpp measures deviation across threads; gcc needs pthread linked.
find_package(Threads REQUIRED)

add_library(${PROJECT_NAME} SHARED
  src/napi_binding.cc
  $<TARGET_OBJECTS:occ_core>
  ${CMAKE_JS_SRC}
)

# .node is the Node.js native addon extension; no "lib" prefix.
set_target_properties(${PROJECT_NAME} PROPERTIES
  PREFIX ""
  SUFFIX ".node"
)

target_include_directories(${PROJECT_NAME} PRIVATE
  ${CMAKE_JS_INC}
  ${NODE_ADDON_API_DIR}
)

target_link_libraries(${PROJECT_NAME} PRIVATE
  ${CMAKE_JS_LIB}
  Threads::Threads
  ${OCC_LIBS}
)

# The JavaScriptCore host (test/jsc_host.cc) runs occ-bridge.cjs through the
# adapter the iPad uses, so the two engines can be compared on a Mac
# (jscBridge.test.js).  JavaScriptCore ships with macOS; elsewhere there is
# nothing to build.
if(APPLE)
  add_executable(occ_jsc_host
    test/jsc_host.cc
    src/jsc_binding.cc
    $<TARGET_OBJECTS:occ_core>
  )
  target_link_libraries(occ_jsc_host PRIVATE
    Threads::Threads
    ${OCC_LIBS}
    "-framework JavaScriptCore"
  )
endif()

# NAPI_CPP_EXCEPTIONS lets node-addon-api throw Napi::Error from catch blocks.
# NAPI_VERSION=9 matches Node.js 24 (N-API was stabilised at v9 in Node 18).
target_compile_definitions(${PROJECT_NAME} PRIVATE
  NAPI_CPP_EXCEPTIONS
  NAPI_VERSION=9
)
if(MSVC)
  target_compile_options(${PROJECT_NAME} PRIVATE /EHa /utf-8)
  target_compile_definitions(${PROJECT_NAME} PRIVATE NOMINMAX)
endif()
