@echo off
rem Builds the GPU worker binary (RCKangaroo fork) on Windows.
rem Needs: NVIDIA driver, CUDA Toolkit 12.x, Visual Studio 2022 (C++ workload), cmake.
rem Then run "node gpu\selftest.js" before joining a pool.
cd /d "%~dp0rckangaroo" || exit /b 1
cmake -S . -B build %* || exit /b 1
cmake --build build --config Release || exit /b 1
echo.
echo built %cd%\build\bin\rckangaroo.exe
echo next: node gpu\selftest.js
