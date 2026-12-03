// Driver-API stubs for the CPU emulator. The turbo cubin path is never taken
// (the fake device reports sm_86), so these only need to compile.
#pragma once
#include "cuda_runtime.h"
typedef int CUresult;
enum { CUDA_SUCCESS = 0, CU_FUNC_ATTRIBUTE_MAX_DYNAMIC_SHARED_SIZE_BYTES = 8 };
typedef void* CUmodule;
typedef void* CUfunction;
typedef unsigned long long CUdeviceptr;
inline CUresult cuModuleLoad(CUmodule*, const char*) { return 1; }
inline CUresult cuModuleGetFunction(CUfunction*, CUmodule, const char*) { return 1; }
inline CUresult cuFuncSetAttribute(CUfunction, int, int) { return 1; }
inline CUresult cuLaunchKernel(CUfunction, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, cudaStream_t, void**, void**) { return 1; }
inline CUresult cuModuleGetGlobal(CUdeviceptr*, size_t*, CUmodule, const char*) { return 1; }
inline CUresult cuMemcpyHtoD(CUdeviceptr, const void*, size_t) { return 1; }
