// CPU emulator for the mobpool fork: a fake CUDA runtime so the fork's
// host code (pool mode, checkpointing, DP stream) can run end to end on a
// machine without an NVIDIA GPU. Device memory is host memory; the kernels are
// CPU ports of RCGpuCore.cu (kernels_cpu.cpp). Test-only, never shipped.
#pragma once
#include <cstddef>
#include <cstdlib>
#include <cstring>

typedef int cudaError_t;
enum { cudaSuccess = 0, cudaErrorUnknown = 999, cudaErrorMemoryAllocation = 2 };
enum cudaMemcpyKind { cudaMemcpyHostToDevice = 1, cudaMemcpyDeviceToHost = 2 };
enum { cudaDeviceScheduleBlockingSync = 4, cudaLimitPersistingL2CacheSize = 6 };
enum cudaAccessProperty { cudaAccessPropertyNormal = 0, cudaAccessPropertyStreaming = 1, cudaAccessPropertyPersisting = 2 };
enum { cudaStreamAttributeAccessPolicyWindow = 1, cudaFuncAttributeMaxDynamicSharedMemorySize = 8 };
typedef void* cudaStream_t;

struct cudaAccessPolicyWindow { void* base_ptr; size_t num_bytes; float hitRatio; cudaAccessProperty hitProp; cudaAccessProperty missProp; };
union cudaStreamAttrValue { cudaAccessPolicyWindow accessPolicyWindow; };

struct cudaDeviceProp {
  char name[256]; size_t totalGlobalMem; int multiProcessorCount; int major; int minor;
  int pciBusID; int l2CacheSize; int persistingL2CacheMaxSize;
};

struct dim3 { unsigned x = 1, y = 1, z = 1; };

inline int emu_sm_count() { const char* s = getenv("RCK_EMU_SM"); int n = s ? atoi(s) : 1; return n > 0 ? n : 1; }

inline cudaError_t cudaMalloc(void** p, size_t n) { *p = calloc(1, n ? n : 1); return *p ? cudaSuccess : cudaErrorMemoryAllocation; }
inline cudaError_t cudaFree(void* p) { free(p); return cudaSuccess; }
inline cudaError_t cudaMemcpy(void* d, const void* s, size_t n, cudaMemcpyKind) { memcpy(d, s, n); return cudaSuccess; }
inline cudaError_t cudaMemset(void* d, int v, size_t n) { memset(d, v, n); return cudaSuccess; }
inline cudaError_t cudaSetDevice(int) { return cudaSuccess; }
inline cudaError_t cudaSetDeviceFlags(unsigned) { return cudaSuccess; }
// RCK_EMU_GPUS=2 pretends to be a machine with two cards (they share the same jump tables, which hold
// the same values on every card), to test the multi-GPU path
inline cudaError_t cudaGetDeviceCount(int* n) { const char* s = getenv("RCK_EMU_GPUS"); int k = s ? atoi(s) : 1; *n = k > 0 ? k : 1; return cudaSuccess; }
inline cudaError_t cudaRuntimeGetVersion(int* v) { *v = 12080; return cudaSuccess; }
inline cudaError_t cudaDriverGetVersion(int* v) { *v = 12080; return cudaSuccess; }
inline cudaError_t cudaDeviceSetLimit(int, size_t) { return cudaSuccess; }
inline cudaError_t cudaStreamSetAttribute(cudaStream_t, int, const cudaStreamAttrValue*) { return cudaSuccess; }
inline const char* cudaGetErrorString(cudaError_t) { return "emulator error"; }
inline cudaError_t cudaGetDeviceProperties(cudaDeviceProp* p, int) {
  memset(p, 0, sizeof(*p));
  strcpy(p->name, "CPU emulator (reference kernels)");
  p->totalGlobalMem = 1ull << 32; p->multiProcessorCount = emu_sm_count(); p->major = 8; p->minor = 6;
  return cudaSuccess;
}
