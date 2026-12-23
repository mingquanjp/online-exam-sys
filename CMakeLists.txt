# Khai báo target C và CTest. Việc build Node và Electron do npm workspace đảm nhiệm.
cmake_minimum_required(VERSION 3.24)
project(online_exam_sys VERSION 0.1.0 LANGUAGES C)

if(NOT UNIX)
    message(FATAL_ERROR "The native targets require POSIX. Use Linux (or macOS for development).")
endif()

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

include(cmake/Dependencies.cmake)

add_library(exam_build_options INTERFACE)
target_compile_definitions(exam_build_options INTERFACE _POSIX_C_SOURCE=200809L)
target_compile_options(exam_build_options INTERFACE
    $<$<C_COMPILER_ID:GNU,Clang,AppleClang>:-Wall;-Wextra;-Wpedantic;-Werror>)

add_library(exam_common STATIC src/common/build_info.c src/common/tx.c src/common/rx.c src/common/validation.c src/common/envelope.c src/common/config.c)
target_include_directories(exam_common PUBLIC src/common/include)
target_link_libraries(exam_common PUBLIC exam_build_options exam_cjson)
target_compile_definitions(exam_common PRIVATE EXAM_VERSION="${PROJECT_VERSION}")

add_library(exam_client_transport STATIC src/client/client.c)
target_include_directories(exam_client_transport PUBLIC src/client)
target_compile_definitions(exam_client_transport PRIVATE EXAM_VERSION="${PROJECT_VERSION}")
target_link_libraries(exam_client_transport PUBLIC exam_common sodium::sodium)

add_executable(exam-client src/client/main.c)
target_link_libraries(exam-client PRIVATE exam_client_transport)

add_library(exam_server_transport STATIC src/server/transport/reactor.c)
target_include_directories(exam_server_transport PUBLIC src/server/transport)
target_link_libraries(exam_server_transport PUBLIC exam_common)

find_package(Threads REQUIRED)
add_library(exam_server_logging STATIC src/server/bridge/log.c)
target_include_directories(exam_server_logging PUBLIC src/server/bridge)
target_link_libraries(exam_server_logging PUBLIC exam_common Threads::Threads)

add_library(exam_server_bridge STATIC src/server/bridge/bp_router.c src/server/bridge/launcher.c)
target_include_directories(exam_server_bridge PUBLIC src/server/bridge)
target_link_libraries(exam_server_bridge PUBLIC exam_server_transport exam_server_logging)

add_executable(exam-server src/server/main.c)
target_link_libraries(exam-server PRIVATE exam_server_bridge sodium::sodium)

include(CTest)
if(BUILD_TESTING)
    add_executable(exam-client-test tests/client_test.c)
    target_link_libraries(exam-client-test PRIVATE exam_client_transport exam_server_transport)
    add_test(NAME transport.client COMMAND exam-client-test)
    set_tests_properties(transport.client PROPERTIES WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 30)

    # Hook pause/read chỉ có trong bản test, không thêm tùy chọn runtime/config.
    add_executable(exam-log-test tests/log_test.c src/server/bridge/log.c)
    target_include_directories(exam-log-test PRIVATE src/server/bridge)
    target_compile_definitions(exam-log-test PRIVATE EXAM_LOG_TESTING=1)
    target_link_libraries(exam-log-test PRIVATE exam_common Threads::Threads)
    add_test(NAME logging.bounded COMMAND exam-log-test)
    set_tests_properties(logging.bounded PROPERTIES WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 30)

    add_executable(exam-reactor-test tests/reactor_test.c)
    target_link_libraries(exam-reactor-test PRIVATE exam_server_bridge exam_server_logging)
    add_test(NAME transport.reactor COMMAND exam-reactor-test)
    set_tests_properties(transport.reactor PROPERTIES TIMEOUT 30)
    add_test(NAME transport.bp-routing COMMAND exam-reactor-test --bp)
    set_tests_properties(transport.bp-routing PROPERTIES TIMEOUT 30)

    add_executable(exam-config-test tests/config_test.c)
    target_link_libraries(exam-config-test PRIVATE exam_common)
    add_test(NAME config.loader COMMAND exam-config-test)
    set_tests_properties(config.loader PROPERTIES WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 10)

    add_executable(exam-validation-test tests/validation_test.c)
    target_link_libraries(exam-validation-test PRIVATE exam_common)
    add_test(NAME validation.c COMMAND exam-validation-test)
    set_tests_properties(validation.c PROPERTIES WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 10)

    add_test(NAME foundation.client-version COMMAND exam-client --version)
    add_test(NAME foundation.server-version COMMAND exam-server --version)

    add_executable(exam-tx-test tests/tx_test.c)
    target_link_libraries(exam-tx-test PRIVATE exam_common)
    # Chỉ bộ test Linux thay kết quả write để tạo EINTR có thể tái lập.
    if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
        target_compile_definitions(exam-tx-test PRIVATE EXAM_TEST_WRAP_WRITE=1)
        target_link_options(exam-tx-test PRIVATE "LINKER:--wrap=write")
    endif()
    add_test(NAME transport.tx COMMAND exam-tx-test)
    set_tests_properties(transport.tx PROPERTIES TIMEOUT 10)

    add_executable(exam-rx-test tests/rx_test.c)
    target_link_libraries(exam-rx-test PRIVATE exam_common)
    add_test(NAME transport.rx COMMAND exam-rx-test)
    set_tests_properties(transport.rx PROPERTIES TIMEOUT 10)
endif()
