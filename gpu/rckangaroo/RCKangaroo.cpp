// This file is a part of RCKangaroo software
// (c) 2024, RetiredCoder (RC)
// License: GPLv3, see "LICENSE.TXT" file
// https://github.com/RetiredC


#include <iostream>
#include <vector>
#include <thread>
#include <random>
#include <csignal>
#include <cstdlib>

#include "cuda_runtime.h"
#include "cuda.h"

#include "defs.h"
#include "utils.h"
#include "GpuKang.h"


EcJMP EcJumps1[JMP_CNT];
EcJMP EcJumps2[JMP_CNT];
EcJMP EcJumps3[JMP_CNT];

RCGpuKang* GpuKangs[MAX_GPU_CNT];
int GpuCnt;
volatile long ThrCnt;
volatile bool gSolved;

EcInt Int_HalfRange;
EcPoint Pnt_HalfRange;
EcPoint Pnt_NegHalfRange;
EcInt x32;
EcPoint Pntx32;
Ec ec;

CriticalSection csAddPoints;
u8* pPntList;
u8* pPntList2;
volatile int PntIndex;
TFastBase db;
EcPoint gPntToSolve;
EcInt gPrivKey;

volatile u64 TotalOps;
u32 TotalSolved;
u32 gTotalErrors;
volatile u64 PntTotalOps;
bool IsBench;

u32 gDP;
u32 gRange;
EcInt gStart;
bool gStartSet;
EcPoint gPubKey;
u8 gGPUs_Mask[MAX_GPU_CNT];
char gTamesFileName[1024];
double gMax;
bool gGenMode; //tames generation mode
bool gIsOpsLimit;

// kangaroo-pool fork: stream DPs to a pool coordinator instead of solving locally
bool gPoolMode;
u32 gPoolDP;            //output level; above 32 the full x is recomputed on CPU
bool gPoolStdin;        //read "stop"/"save" commands from stdin (used by the bridge)
char gStatePrefix[1000];
u32 gStateSec;
volatile bool gStopReq;
volatile bool gBridgeLost; //kangaroo-pool fork: stdin closed without "stop": the bridge died
volatile bool gSaveNow;
bool gPoolInfo; //kangaroo-pool fork: print herd sizes and exit
u32 gPoolDuty;  //kangaroo-pool fork: percent of the time each GPU computes (effort modes); it rests in between
EcPoint gPntWild;

#pragma pack(push, 1)
struct DBRec
{
	u8 x[12];
	u8 d[22];
	u8 type; //0 - tame, 1 - wild1, 2 - wild2
};
#pragma pack(pop)

void PrepareJumps(int Range);
bool SolvePointRun(int Range, int DP, double ops, double dp_val, double MaxTotalOps, EcInt* pk_res);

void InitGpus()
{
	GpuCnt = 0;
	int gcnt = 0;
	cudaGetDeviceCount(&gcnt);
	if (gcnt > MAX_GPU_CNT)
		gcnt = MAX_GPU_CNT;

//	gcnt = 1; //dbg
	if (!gcnt)
		return;

	int drv, rt;
	cudaRuntimeGetVersion(&rt);
	cudaDriverGetVersion(&drv);
	char drvver[100];
	sprintf(drvver, "%d.%d/%d.%d", drv / 1000, (drv % 100) / 10, rt / 1000, (rt % 100) / 10);

	printf("CUDA devices: %d, CUDA driver/runtime: %s\r\n", gcnt, drvver);
	cudaError_t cudaStatus;
	for (int i = 0; i < gcnt; i++)
	{
		cudaStatus = cudaSetDevice(i);
		if (cudaStatus != cudaSuccess)
		{
			printf("cudaSetDevice for gpu %d failed!\r\n", i);
			continue;
		}

		if (!gGPUs_Mask[i])
			continue;

		cudaDeviceProp deviceProp;
		cudaGetDeviceProperties(&deviceProp, i);
		printf("GPU %d: %s, %.2f GB, %d CUs, cap %d.%d, PCI %d, L2 size: %d KB\r\n", i, deviceProp.name, ((float)(deviceProp.totalGlobalMem / (1024 * 1024))) / 1024.0f, deviceProp.multiProcessorCount, deviceProp.major, deviceProp.minor, deviceProp.pciBusID, deviceProp.l2CacheSize / 1024);
		int cm = deviceProp.major * 10 + deviceProp.minor;

		if (deviceProp.major < 6)
		{
			printf("GPU %d - not supported, skip\r\n", i);
			continue;
		}

		cudaSetDeviceFlags(cudaDeviceScheduleBlockingSync);

		GpuKangs[GpuCnt] = new RCGpuKang();
		GpuKangs[GpuCnt]->CudaIndex = i;
		GpuKangs[GpuCnt]->persistingL2CacheMaxSize = deviceProp.persistingL2CacheMaxSize;
		GpuKangs[GpuCnt]->mpCnt = deviceProp.multiProcessorCount;
		GpuKangs[GpuCnt]->JumperInd = GpuCnt;
		GpuKangs[GpuCnt]->StatePath[0] = 0;
		GpuKangs[GpuCnt]->SeedPath[0] = 0;
		GpuKangs[GpuCnt]->SaveReq = false;

		if ((cm != 89) && (cm != 120))
		{
			GpuKangs[GpuCnt]->sm_inv_cnt = 0;
			printf("GPU %d: use 3.x version of RCKangaroo to get better performance!\r\n", i);
		}
		else
		{
			GpuKangs[GpuCnt]->Is5xxx = (deviceProp.major == 12);
			GpuKangs[GpuCnt]->sm_inv_cnt = GpuKangs[GpuCnt]->Is5xxx ? (GpuKangs[GpuCnt]->mpCnt / 24) : (GpuKangs[GpuCnt]->mpCnt / 32);
			if (!GpuKangs[GpuCnt]->sm_inv_cnt)
				GpuKangs[GpuCnt]->sm_inv_cnt = 1;
			printf("GPU %d: turbo kernel is enabled!\r\n", i);
		}
		GpuCnt++;
	}
	printf("Total GPUs for work: %d\r\n", GpuCnt);
}
#ifdef _WIN32
u32 __stdcall kang_thr_proc(void* data)
{
	RCGpuKang* Kang = (RCGpuKang*)data;
	Kang->Execute();
	InterlockedDecrement(&ThrCnt);
	return 0;
}
#else
void* kang_thr_proc(void* data)
{
	RCGpuKang* Kang = (RCGpuKang*)data;
	Kang->Execute();
	__sync_fetch_and_sub(&ThrCnt, 1);
	return 0;
}
#endif
void AddPointsToList(u32* data, int pnt_cnt, u32 KangCnt, u64 ops_cnt, int JumperInd)
{
	for (int i = 0; i < pnt_cnt; i++) //convert KangInd to KangType
	{
		u32* p = data + (GPU_DP_SIZE / 4) * i;
		int KangInd = p[10];
		p[11] = (u32)KangInd | ((u32)JumperInd << 24); //kangaroo-pool fork: kangaroo and GPU, for replay checks and restarts
		p[10] = (KangInd < KangCnt / 3) ? TAME : WILD;

		//optional: restart kang after DP
		//GpuKangs[JumperInd]->ToRestartKangaroo(KangInd);
	}
	csAddPoints.Enter();
	if (PntIndex + pnt_cnt >= MAX_CNT_LIST)
	{
		csAddPoints.Leave();
		printf("DPs buffer overflow, some points lost, increase DP value!\r\n");
		return;
	}
	memcpy(pPntList + GPU_DP_SIZE * PntIndex, data, pnt_cnt * GPU_DP_SIZE);
	PntIndex += pnt_cnt;
	PntTotalOps += ops_cnt;
	csAddPoints.Leave();
}

bool Collision_SOTA(EcPoint& pnt, EcInt t, int TameType, EcInt w, int WildType, bool IsNeg)
{
	if (IsNeg)
		t.Neg();
	if (TameType == TAME)
	{
		gPrivKey = t;
		gPrivKey.Sub(w);
		EcInt sv = gPrivKey;
		EcPoint P = ec.MultiplyG(gPrivKey);
		if (P.IsEqual(pnt))
			return true;
		gPrivKey = sv;
		gPrivKey.Neg();
		P = ec.MultiplyG(gPrivKey);
		return P.IsEqual(pnt);
	}
	else
	{
		gPrivKey = t;
		gPrivKey.Sub(w);
		if (gPrivKey.data[4] >> 63)
			gPrivKey.Neg();
		gPrivKey.ShiftRight(1);
		EcInt sv = gPrivKey;
		EcPoint P = ec.MultiplyG(gPrivKey);
		if (P.IsEqual(pnt))
			return true;
		gPrivKey = sv;
		gPrivKey.Neg();
		P = ec.MultiplyG(gPrivKey);
		return P.IsEqual(pnt);
	}
}

void CheckNewPoints()
{
	csAddPoints.Enter();
	if (!PntIndex)
	{
		csAddPoints.Leave();
		return;
	}

	int cnt = PntIndex;
	memcpy(pPntList2, pPntList, GPU_DP_SIZE * cnt);
	PntIndex = 0;
	csAddPoints.Leave();

	for (int i = 0; i < cnt; i++)
	{
		DBRec nrec;
		u8* p = pPntList2 + i * GPU_DP_SIZE;
		memcpy(nrec.x, p, 12);
		memcpy(nrec.d, p + 16, 22);
		nrec.type = gGenMode ? TAME : p[40];

		DBRec* pref = (DBRec*)db.FindOrAddDataBlock((u8*)&nrec);
		if (gGenMode)
			continue;
		if (pref)
		{
			//in db we dont store first 3 bytes so restore them
			DBRec tmp_pref;
			memcpy(&tmp_pref, &nrec, 3);
			memcpy(((u8*)&tmp_pref) + 3, pref, sizeof(DBRec) - 3);
			pref = &tmp_pref;

			if (pref->type == nrec.type)
			{
				if (pref->type == TAME)
					continue;

				//if it's wild, we can find the key from the same type if distances are different
				if (*(u64*)pref->d == *(u64*)nrec.d)
					continue;
				//else
				//	ToLog("key found by same wild");
			}

			EcInt w, t;
			int TameType, WildType;
			if (pref->type != TAME)
			{
				memcpy(w.data, pref->d, sizeof(pref->d));
				if (pref->d[21] == 0xFF) memset(((u8*)w.data) + 22, 0xFF, 18);
				memcpy(t.data, nrec.d, sizeof(nrec.d));
				if (nrec.d[21] == 0xFF) memset(((u8*)t.data) + 22, 0xFF, 18);
				TameType = nrec.type;
				WildType = pref->type;
			}
			else
			{
				memcpy(w.data, nrec.d, sizeof(nrec.d));
				if (nrec.d[21] == 0xFF) memset(((u8*)w.data) + 22, 0xFF, 18);
				memcpy(t.data, pref->d, sizeof(pref->d));
				if (pref->d[21] == 0xFF) memset(((u8*)t.data) + 22, 0xFF, 18);
				TameType = TAME;
				WildType = nrec.type;
			}

			bool res = Collision_SOTA(gPntToSolve, t, TameType, w, WildType, false) || Collision_SOTA(gPntToSolve, t, TameType, w, WildType, true);
			if (!res)
			{
				printf("Collision Error\r\n");
				gTotalErrors++;
				continue;
			}
			gSolved = true;
			break;
		}
	}
}

void ShowStats(u64 tm_start, double exp_ops, double dp_val)
{
#ifdef DEBUG_MODE
	for (int i = 0; i <= MD_LEN; i++)
	{
		u64 val = 0;
		for (int j = 0; j < GpuCnt; j++)
		{
			val += GpuKangs[j]->dbg[i];
		}
		if (val)
			printf("Loop size %d: %llu\r\n", i, val);
	}
#endif

	int speed = GpuKangs[0]->GetStatsSpeed();
	for (int i = 1; i < GpuCnt; i++)
		speed += GpuKangs[i]->GetStatsSpeed();

	u64 est_dps_cnt = (u64)(exp_ops / dp_val);
	u64 exp_sec = 0xFFFFFFFFFFFFFFFFull;
	if (speed)
		exp_sec = (u64)((exp_ops / 1000000) / speed); //in sec
	u64 exp_days = exp_sec / (3600 * 24);
	int exp_hours = (int)(exp_sec - exp_days * (3600 * 24)) / 3600;
	int exp_min = (int)(exp_sec - exp_days * (3600 * 24) - exp_hours * 3600) / 60;

	u64 sec = (GetTickCount64() - tm_start) / 1000;
	u64 days = sec / (3600 * 24);
	int hours = (int)(sec - days * (3600 * 24)) / 3600;
	int min = (int)(sec - days * (3600 * 24) - hours * 3600) / 60;
	 
	printf("%sSpeed: %d MKeys/s, Err: %d, DPs: %lluK/%lluK, Time: %llud:%02dh:%02dm/%llud:%02dh:%02dm\r\n", gGenMode ? "GEN: " : (IsBench ? "BENCH: " : "MAIN: "), speed, gTotalErrors, db.GetBlockCnt()/1000, est_dps_cnt/1000, days, hours, min, exp_days, exp_hours, exp_min);
}

bool SolvePoint(EcPoint PntToSolve, int Range, int DP, EcInt* pk_res)
{
	if ((Range < 32) || (Range > 180))
	{
		printf("Unsupported Range value (%d)!\r\n", Range);
		return false;
	}
	if ((DP < 14) || (DP > 32)) 
	{
		printf("Unsupported DP value (%d)!\r\n", DP);
		return false;
	}

	printf("\r\nSolving point: Range %d bits, DP %d, start...\r\n", Range, DP);
	double ops = 1.15 * pow(2.0, Range / 2.0);
	double dp_val = (double)(1ull << DP);
	u64 total_kangs = GpuKangs[0]->CalcKangCnt();
	for (int i = 1; i < GpuCnt; i++)
		total_kangs += GpuKangs[i]->CalcKangCnt();
	double path_single_kang = ops / total_kangs;
	double DPs_per_kang = path_single_kang / dp_val;
	printf("Estimated DPs per kangaroo (ideal): %.2f.%s\r\n", DPs_per_kang, (DPs_per_kang < 5) ? " DP overhead is big, use less DP value if possible!" : "");

	if (DPs_per_kang < 0.001)
		DPs_per_kang = 0.001;
	double K = 1.15 + (0.07 + 0.76 / sqrt(DPs_per_kang)) / (1 + 0.30 * DPs_per_kang); //real K with DP overhead. Empirical formula.
	printf("Estimated K with DP overhead: %.2f (DP overhead is about %d%%)\r\n", K, int(0.5 + 100 * (K / 1.15 - 1.0)) );
	ops = K * pow(2.0, Range / 2.0);

	double ram = (32 + 4 + 4) * ops / dp_val; //+4 for grow allocation and memory fragmentation
	ram += sizeof(TListRec) * 256 * 256 * 256; //3byte-prefix table
	ram /= (1024 * 1024 * 1024); //GB
	printf("SOTA v2 method, estimated ops: 2^%.3f, RAM for DPs: %.3f GB.\r\n", log2(ops), ram);
	gIsOpsLimit = false;
	double MaxTotalOps = 0.0;
	if (gMax > 0)
	{
		MaxTotalOps = gMax * ops;
		double ram_max = (32 + 4 + 4) * MaxTotalOps / dp_val; //+4 for grow allocation and memory fragmentation
		ram_max += sizeof(TListRec) * 256 * 256 * 256; //3byte-prefix table
		ram_max /= (1024 * 1024 * 1024); //GB
		printf("Max allowed number of ops: 2^%.3f, max RAM for DPs: %.3f GB\r\n", log2(MaxTotalOps), ram_max);
	}



	if (!gGenMode && gTamesFileName[0])
	{
		printf("load tames...\r\n");
		if (db.LoadFromFile(gTamesFileName))
		{
			printf("tames loaded\r\n");
			if (db.Header[0] != gRange)
			{
				printf("loaded tames have different range, they cannot be used, clear\r\n");
				db.Clear();
			}
		}
		else
			printf("tames loading failed\r\n");
	}

	PntTotalOps = 0;
	PntIndex = 0;
	PrepareJumps(Range);
	SetRndSeed(GetTickCount64());

	Int_HalfRange.Set(1);
	Int_HalfRange.ShiftLeft(Range - 1);
	Pnt_HalfRange = ec.MultiplyG(Int_HalfRange);
	Pnt_NegHalfRange = Pnt_HalfRange;
	Pnt_NegHalfRange.y.NegModP();
	gPntToSolve = PntToSolve;

//prepare GPUs
	for (int i = 0; i < GpuCnt; i++)
		if (!GpuKangs[i]->Prepare(PntToSolve, Range, DP, EcJumps1, EcJumps2, EcJumps3))
		{
			GpuKangs[i]->Failed = true;
			printf("GPU %d Prepare failed\r\n", GpuKangs[i]->CudaIndex);
		}

	return SolvePointRun(Range, DP, ops, dp_val, MaxTotalOps, pk_res);
}

//kangaroo-pool fork: the jump tables, unchanged from upstream but shared by
//SolvePoint and PoolRun. Every pool client regenerates these exact tables
//(src/rck.js), which is what puts all of them in one DP space.
void PrepareJumps(int Range)
{
	SetRndSeed(0); //use same seed to make tames from file compatible
//prepare jumps
	EcInt minjump, t;
	minjump.Set(1);
	minjump.ShiftLeft(Range / 2 + 3);
	for (int i = 0; i < JMP_CNT; i++)
	{
		EcJumps1[i].dist = minjump;
		t.RndMax(minjump);
		EcJumps1[i].dist.Add(t);
		EcJumps1[i].dist.data[0] &= 0xFFFFFFFFFFFFFFFE; //must be even
		EcJumps1[i].p = ec.MultiplyG(EcJumps1[i].dist);
	}

	minjump.Set(1);
	minjump.ShiftLeft(Range - 10); //large jumps for L1S2 loops. Must be almost RANGE_BITS
	for (int i = 0; i < JMP_CNT; i++)
	{
		EcJumps2[i].dist = minjump;
		t.RndMax(minjump);
		EcJumps2[i].dist.Add(t);
		EcJumps2[i].dist.data[0] &= 0xFFFFFFFFFFFFFFFE; //must be even
		EcJumps2[i].p = ec.MultiplyG(EcJumps2[i].dist);
	}

	minjump.Set(1);
	minjump.ShiftLeft(Range - 10 - 2); //large jumps for loops >2
	for (int i = 0; i < JMP_CNT; i++)
	{
		EcJumps3[i].dist = minjump;
		t.RndMax(minjump);
		EcJumps3[i].dist.Add(t);
		EcJumps3[i].dist.data[0] &= 0xFFFFFFFFFFFFFFFE; //must be even
		EcJumps3[i].p = ec.MultiplyG(EcJumps3[i].dist);
	}
}

bool SolvePointRun(int Range, int DP, double ops, double dp_val, double MaxTotalOps, EcInt* pk_res)
{
	double K;
	u64 tm0 = GetTickCount64();
	printf("GPUs started...\r\n");

#ifdef _WIN32
	HANDLE thr_handles[MAX_GPU_CNT];
#else
	pthread_t thr_handles[MAX_GPU_CNT];
#endif

	u32 ThreadID;
	gSolved = false;
	ThrCnt = GpuCnt;
	for (int i = 0; i < GpuCnt; i++)
	{
#ifdef _WIN32
		thr_handles[i] = (HANDLE)_beginthreadex(NULL, 0, kang_thr_proc, (void*)GpuKangs[i], 0, &ThreadID);
#else
		pthread_create(&thr_handles[i], NULL, kang_thr_proc, (void*)GpuKangs[i]);
#endif
	}

	u64 tm_stats = GetTickCount64();
	while (!gSolved)
	{
		CheckNewPoints();
		Sleep(10);
		if (GetTickCount64() - tm_stats > 10 * 1000)
		{
			ShowStats(tm0, ops, dp_val);
			tm_stats = GetTickCount64();
		}

		if ((MaxTotalOps > 0.0) && (PntTotalOps > MaxTotalOps))
		{
			gIsOpsLimit = true;
			printf("Operations limit reached\r\n");
			break;
		}
	}

	printf("Stopping work ...\r\n");
	for (int i = 0; i < GpuCnt; i++)
		GpuKangs[i]->Stop();
	while (ThrCnt)
		Sleep(10);
	for (int i = 0; i < GpuCnt; i++)
	{
#ifdef _WIN32
		CloseHandle(thr_handles[i]);
#else
		pthread_join(thr_handles[i], NULL);
#endif
	}

	if (gIsOpsLimit)
	{
		if (gGenMode)
		{
			printf("saving tames...\r\n");
			db.Header[0] = gRange; 
			if (db.SaveToFile(gTamesFileName))
				printf("tames saved\r\n");
			else
				printf("tames saving failed\r\n");
		}
		db.Clear();
		return false;
	}

	K = (double)PntTotalOps / pow(2.0, Range / 2.0);
	printf("Point solved, K: %.3f (with DP and GPU overheads)\r\n\r\n", K);
	db.Clear();
	*pk_res = gPrivKey;
	return true;
}

/////////////////////////////////////////////////////////////////////////////
// kangaroo-pool fork: pool mode
//
// The GPUs walk exactly as upstream. Instead of a local DP table, every DP is
// written to stdout as one line for the pool bridge (gpu/pool-bridge.js):
//
//   DP <type 0|1> <x: low 128 bits, hex> <distance: signed hex> <kangaroo index>
//
// If the pool's level is above 32 (the GPU mask is 32-bit), the full point is
// recomputed on the CPU from the distance and only DPs passing the pool level
// are sent; that check also proves the GPU computed the point correctly.
// Below that, a few DPs per second are spot-checked the same way.

static u64 gPoolSent, gPoolDropped;
static u32 gPoolBad;

static void PoolSignal(int)
{
	static volatile sig_atomic_t hits = 0;
	hits = hits + 1;
	if (hits >= 2)
		std::_Exit(2); //second Ctrl-C: give up on the clean checkpoint
	gStopReq = true;
}

static void PoolStdinWatch()
{
	char buf[256];
	while (fgets(buf, sizeof(buf), stdin))
	{
		if (!strncmp(buf, "stop", 4))
		{
			gStopReq = true;
			return;
		}
		if (!strncmp(buf, "save", 4))
			gSaveNow = true;
		int g;
		unsigned int k;
		if (sscanf(buf, "restart %d %u", &g, &k) == 2) //this walk merged into another: start it afresh
			for (int i = 0; i < GpuCnt; i++)
				if (GpuKangs[i]->CudaIndex == g && (int)k < GpuKangs[i]->KangCnt)
					GpuKangs[i]->ToRestartKangaroo((int)k);
	}
	//the bridge went away: points printed since it last read are gone, so do not
	//checkpoint past them; the next run resumes from the last periodic checkpoint
	//and reports them again
	gBridgeLost = true;
	gStopReq = true;
}

static bool PoolIsDP(EcInt& x, u32 bits)
{
	u32 top = ((u32*)x.data)[7];
	if (bits <= 32)
		return (top & (u32)((1ull << bits) - 1)) == 0;
	return top == 0 && (((u32*)x.data)[6] & (u32)((1ull << (bits - 32)) - 1)) == 0;
}

//minimal lowercase hex of a non-negative EcInt (up to 256 bits)
static void PoolHex(EcInt& v, char* out)
{
	int n = 3;
	while (n > 0 && !v.data[n])
		n--;
	int len = sprintf(out, "%llx", (unsigned long long)v.data[n]);
	for (int i = n - 1; i >= 0; i--)
		len += sprintf(out + len, "%016llx", (unsigned long long)v.data[i]);
}

void PoolFlushPoints()
{
	csAddPoints.Enter();
	int cnt = PntIndex;
	if (!cnt)
	{
		csAddPoints.Leave();
		return;
	}
	memcpy(pPntList2, pPntList, GPU_DP_SIZE * cnt);
	PntIndex = 0;
	csAddPoints.Leave();

	static u64 budget_tm = 0;
	static int budget = 0;
	u64 now = GetTickCount64();
	if (now - budget_tm >= 1000)
	{
		budget_tm = now;
		budget = 20; //spot-checks per second when the GPU level is the pool level
	}
	bool need_full = gPoolDP > gDP;

	for (int i = 0; i < cnt; i++)
	{
		u8* p = pPntList2 + i * GPU_DP_SIZE;
		u32 type = ((u32*)p)[10];
		u32 kang = ((u32*)p)[11] & 0xFFFFFF;
		int gpu = GpuKangs[((u32*)p)[11] >> 24]->CudaIndex;

		//192-bit two's complement distance -> sign + magnitude
		EcInt d;
		d.SetZero();
		memcpy(d.data, p + 16, 24);
		bool neg = (d.data[2] >> 63) != 0;
		if (neg)
		{
			memset(((u8*)d.data) + 24, 0xFF, 16);
			d.Neg();
		}

		if (need_full || budget > 0)
		{
			if (!need_full)
				budget--;
			EcPoint pnt = ec.MultiplyG(d);
			if (neg)
				pnt.y.NegModP();
			if (type == WILD)
				pnt = ec.AddPoints(gPntWild, pnt);
			if (memcmp(pnt.x.data, p, 16))
			{
				gPoolBad++;
				printf("BADDP kang %u: GPU point does not match its distance (overclock/thermal fault?)\r\n", kang);
				continue;
			}
			if (need_full && !PoolIsDP(pnt.x, gPoolDP))
			{
				gPoolDropped++;
				continue;
			}
		}

		char ds[80];
		ds[0] = '-';
		PoolHex(d, neg ? ds + 1 : ds);
		printf("DP %u %016llx%016llx %s %u %d\n", type, (unsigned long long)((u64*)p)[1], (unsigned long long)((u64*)p)[0], ds, kang, gpu);
		gPoolSent++;
	}
}

bool PoolRun(EcPoint PntToSolve, int Range, int DP)
{
	if ((Range < 32) || (Range > 180) || (DP < 14) || (DP > 32))
	{
		printf("pool mode needs -range 32..180 and -dp 14..32\r\n");
		return false;
	}
	if (!gPoolDP)
		gPoolDP = DP;
	if (gPoolDP < (u32)DP || gPoolDP > 64)
	{
		printf("-pool-dp must be between -dp and 64\r\n");
		return false;
	}

	PntIndex = 0;
	PntTotalOps = 0;
	PrepareJumps(Range);
	//start positions must differ between machines: never a time-based seed here
	std::random_device rd;
	SetRndSeed(((u64)rd() << 32) ^ (u64)rd() ^ ((u64)rd() << 16) ^ GetTickCount64());

	gPntToSolve = PntToSolve;
	gPntWild = PntToSolve;
	gPntWild.y.NegModP();

	u64 total_kangs = 0;
	for (int i = 0; i < GpuCnt; i++)
	{
		if (gStatePrefix[0])
		{
			sprintf(GpuKangs[i]->StatePath, "%s-gpu%d.state", gStatePrefix, GpuKangs[i]->CudaIndex);
			sprintf(GpuKangs[i]->SeedPath, "%s-gpu%d.seed", gStatePrefix, GpuKangs[i]->CudaIndex);
		}
		if (!GpuKangs[i]->Prepare(PntToSolve, Range, DP, EcJumps1, EcJumps2, EcJumps3))
		{
			GpuKangs[i]->Failed = true;
			printf("GPU %d Prepare failed\r\n", GpuKangs[i]->CudaIndex);
		}
		else
			total_kangs += GpuKangs[i]->KangCnt;
	}

	signal(SIGINT, PoolSignal);
	signal(SIGTERM, PoolSignal);
#ifndef _WIN32
	signal(SIGPIPE, SIG_IGN); //a dead bridge: stop via stdin EOF, not SIGPIPE
#endif
	if (gPoolStdin)
		std::thread(PoolStdinWatch).detach();

#ifdef _WIN32
	HANDLE thr_handles[MAX_GPU_CNT];
#else
	pthread_t thr_handles[MAX_GPU_CNT];
#endif
	u32 ThreadID;
	ThrCnt = GpuCnt;
	for (int i = 0; i < GpuCnt; i++)
	{
#ifdef _WIN32
		thr_handles[i] = (HANDLE)_beginthreadex(NULL, 0, kang_thr_proc, (void*)GpuKangs[i], 0, &ThreadID);
#else
		pthread_create(&thr_handles[i], NULL, kang_thr_proc, (void*)GpuKangs[i]);
#endif
	}
	printf("POOL READY range %d, gpu dp %d, pool dp %u, %llu kangaroos on %d GPU(s)\r\n", Range, DP, gPoolDP, total_kangs, GpuCnt);
	fflush(stdout);

	u64 tm_stats = GetTickCount64(), tm_save = tm_stats;
	while (!gStopReq && ThrCnt > 0)
	{
		PoolFlushPoints();
		fflush(stdout);
		Sleep(10);
		u64 now = GetTickCount64();
		if (now - tm_stats > 10 * 1000)
		{
			int speed = 0;
			for (int i = 0; i < GpuCnt; i++)
				speed += GpuKangs[i]->GetStatsSpeed();
			printf("STAT speed %d MKeys/s, sent %llu, filtered %llu, bad %u, errors %u\r\n", speed, gPoolSent, gPoolDropped, gPoolBad, gTotalErrors);
			tm_stats = now;
		}
		if (gStatePrefix[0] && (gSaveNow || (gStateSec && now - tm_save > (u64)gStateSec * 1000)))
		{
			for (int i = 0; i < GpuCnt; i++)
				GpuKangs[i]->SaveReq = true;
			gSaveNow = false;
			tm_save = now;
		}
	}

	printf("POOL STOPPING (checkpointing herds)...\r\n");
	fflush(stdout);
	for (int i = 0; i < GpuCnt; i++)
		GpuKangs[i]->Stop();
	while (ThrCnt)
		Sleep(10);
	for (int i = 0; i < GpuCnt; i++)
	{
#ifdef _WIN32
		CloseHandle(thr_handles[i]);
#else
		pthread_join(thr_handles[i], NULL);
#endif
	}
	PoolFlushPoints(); //DPs from the final batches
	printf("POOL STOPPED sent %llu, bad %u\r\n", gPoolSent, gPoolBad);
	fflush(stdout);
	return gPoolBad == 0;
}

bool ParseCommandLine(int argc, char* argv[])
{
	int ci = 1;
	while (ci < argc)
	{
		char* argument = argv[ci];
		ci++;
		if (strcmp(argument, "-gpu") == 0)
		{
			if (ci >= argc)
			{
				printf("error: missed value after -gpu option\r\n");
				return false;
			}
			char* gpus = argv[ci];
			ci++;
			memset(gGPUs_Mask, 0, sizeof(gGPUs_Mask));
			for (int i = 0; i < (int)strlen(gpus); i++)
			{
				if ((gpus[i] < '0') || (gpus[i] > '9'))
				{
					printf("error: invalid value for -gpu option\r\n");
					return false;
				}
				gGPUs_Mask[gpus[i] - '0'] = 1;
			}
		}
		else
		if (strcmp(argument, "-dp") == 0)
		{
			int val = atoi(argv[ci]);
			ci++;
			if ((val < 14) || (val > 60))
			{
				printf("error: invalid value for -dp option\r\n");
				return false;
			}
			gDP = val;
		}
		else
		if (strcmp(argument, "-range") == 0)
		{
			int val = atoi(argv[ci]);
			ci++;
			if ((val < 32) || (val > 170))
			{
				printf("error: invalid value for -range option\r\n");
				return false;
			}
			gRange = val;
		}
		else
		if (strcmp(argument, "-start") == 0)
		{	
			if (!gStart.SetHexStr(argv[ci]))
			{
				printf("error: invalid value for -start option\r\n");
				return false;
			}
			ci++;
			gStartSet = true;
		}
		else
		if (strcmp(argument, "-pubkey") == 0)
		{
			if (!gPubKey.SetHexStr(argv[ci]))
			{
				printf("error: invalid value for -pubkey option\r\n");
				return false;
			}
			ci++;
		}
		else
		if (strcmp(argument, "-tames") == 0)
		{
			strcpy(gTamesFileName, argv[ci]);
			ci++;
		}
		else
		if (strcmp(argument, "-max") == 0)
		{
			double val = atof(argv[ci]);
			ci++;
			if (val < 0.001)
			{
				printf("error: invalid value for -max option\r\n");
				return false;
			}
			gMax = val;
		}
		else
		if (strcmp(argument, "-pool") == 0) //kangaroo-pool fork options
			gPoolMode = true;
		else
		if (strcmp(argument, "-pool-stdin") == 0)
			gPoolStdin = true;
		else
		if (strcmp(argument, "-pool-info") == 0)
			gPoolInfo = true;
		else
		if ((strcmp(argument, "-pool-dp") == 0) && (ci < argc))
		{
			gPoolDP = atoi(argv[ci]);
			ci++;
		}
		else
		if ((strcmp(argument, "-pool-duty") == 0) && (ci < argc))
		{
			int duty = atoi(argv[ci]);
			ci++;
			if ((duty < 1) || (duty > 100))
			{
				printf("error: -pool-duty must be between 1 and 100\r\n");
				return false;
			}
			gPoolDuty = (u32)duty;
		}
		else
		if ((strcmp(argument, "-state") == 0) && (ci < argc))
		{
			if (strlen(argv[ci]) > 900)
			{
				printf("error: -state path too long\r\n");
				return false;
			}
			strcpy(gStatePrefix, argv[ci]);
			ci++;
		}
		else
		if ((strcmp(argument, "-state-sec") == 0) && (ci < argc))
		{
			gStateSec = atoi(argv[ci]);
			ci++;
		}
		else
		{
			printf("error: unknown option %s\r\n", argument);
			return false;
		}
	}
	if (!gPubKey.x.IsZero())
		if (!gStartSet || !gRange || !gDP)
		{
			printf("error: you must also specify -dp, -range and -start options\r\n");
			return false;
		}
	if (gPoolMode && (gPubKey.x.IsZero() || gTamesFileName[0]))
	{
		printf("error: -pool needs -pubkey, -start, -range and -dp, and cannot use -tames\r\n");
		return false;
	}
	if (gTamesFileName[0] && !IsFileExist(gTamesFileName))
	{
		if (gMax == 0.0)
		{
			printf("error: you must also specify -max option to generate tames\r\n");
			return false;
		}
		gGenMode = true;
	}
	return true;
}

int main(int argc, char* argv[])
{
#ifdef _DEBUG	
	_CrtSetDbgFlag(_CRTDBG_ALLOC_MEM_DF | _CRTDBG_LEAK_CHECK_DF);
#endif

	printf("********************************************************************************\r\n");
	printf("*                  RCKangaroo v4.0 (c) 2024-2026 RetiredCoder                  *\r\n");
	printf("********************************************************************************\r\n\r\n");

	printf("This software is free and open-source: https://github.com/RetiredC\r\n");
	printf("It demonstrates fast GPU implementation of SOTA v2 Kangaroo method for solving ECDLP\r\n");
	printf("This version is optimized for 4xxx and 5xxx cards, for older cards use previous versions for best performance!\r\n");
#ifdef _WIN32
	printf("Windows version\r\n");
#else
	printf("Linux version\r\n");
#endif

#ifdef DEBUG_MODE
	printf("DEBUG MODE\r\n\r\n");
#endif

	InitEc();
	SetRndSeed(GetTickCount64());
	gDP = 0;
	gRange = 0;
	gStartSet = false;
	gTamesFileName[0] = 0;
	gMax = 0.0;
	gGenMode = false;
	gIsOpsLimit = false;
	gPoolMode = false;
	gPoolDP = 0;
	gPoolStdin = false;
	gPoolInfo = false;
	gPoolDuty = 100;
	gStatePrefix[0] = 0;
	gStateSec = 300;
	gStopReq = false;
	gBridgeLost = false;
	gSaveNow = false;
	memset(gGPUs_Mask, 1, sizeof(gGPUs_Mask));
	if (!ParseCommandLine(argc, argv))
		return 0;

	InitGpus();

	if (!GpuCnt)
	{
		printf("No supported GPUs detected, exit\r\n");
		return 0;
	}
	if (gPoolInfo) //kangaroo-pool fork: herd size per GPU, so the bridge can fetch that many walks
	{
		for (int i = 0; i < GpuCnt; i++)
			printf("INFO GPU %d kangaroos %d turbo %d\r\n", GpuKangs[i]->CudaIndex,
				BLOCK_SIZE * PNT_GROUP_CNT * (GpuKangs[i]->mpCnt - GpuKangs[i]->sm_inv_cnt), GpuKangs[i]->sm_inv_cnt ? 1 : 0);
		fflush(stdout);
		goto label_end;
	}

	pPntList = (u8*)malloc(MAX_CNT_LIST * GPU_DP_SIZE);
	pPntList2 = (u8*)malloc(MAX_CNT_LIST * GPU_DP_SIZE);
	TotalOps = 0;
	TotalSolved = 0;
	gTotalErrors = 0;
	IsBench = gPubKey.x.IsZero();

	if (!IsBench && !gGenMode)
	{
		printf("\r\nMAIN MODE\r\n\r\n");
		EcPoint PntToSolve, PntOfs;
		EcInt pk, pk_found;

		PntToSolve = gPubKey;
		if (!gStart.IsZero())
		{
			PntOfs = ec.MultiplyG(gStart);
			PntOfs.y.NegModP();
			PntToSolve = ec.AddPoints(PntToSolve, PntOfs);
		}
		x32.Set(1);
		x32.ShiftLeft(gRange - 5);
		Pntx32 = ec.MultiplyG(x32);
		PntToSolve = ec.AddPoints(PntToSolve, Pntx32); //for smooth edges

		char sx[100], sy[100];
		gPubKey.x.GetHexStr(sx);
		gPubKey.y.GetHexStr(sy);
		printf("Solving public key\r\nX: %s\r\nY: %s\r\n", sx, sy);
		gStart.GetHexStr(sx);
		printf("Offset: %s\r\n", sx);

		if (gPoolMode) //kangaroo-pool fork
		{
			setvbuf(stdout, NULL, _IOFBF, 1 << 20); //flushed every 10 ms by PoolRun
			PoolRun(PntToSolve, gRange, gDP);
			goto label_end;
		}

		if (!SolvePoint(PntToSolve, gRange, gDP, &pk_found))
		{
			if (!gIsOpsLimit)
				printf("FATAL ERROR: SolvePoint failed\r\n");
			goto label_end;
		}
		pk_found.AddModP(gStart);
		pk_found.Sub(x32);
		EcPoint tmp = ec.MultiplyG(pk_found);
		if (!tmp.IsEqual(gPubKey))
		{
			printf("FATAL ERROR: SolvePoint found incorrect key\r\n");
			goto label_end;
		}
		//happy end
		char s[100];
		pk_found.GetHexStr(s);
		printf("\r\nPRIVATE KEY: %s\r\n\r\n", s);
		FILE* fp = fopen("RESULTS.TXT", "a");
		if (fp)
		{
			fprintf(fp, "PRIVATE KEY: %s\n", s);
			fclose(fp);
		}
		else //we cannot save the key, show error and wait forever so the key is displayed
		{
			printf("WARNING: Cannot save the key to RESULTS.TXT!\r\n");
			while (1)
				Sleep(100);
		}
	}
	else
	{
		if (gGenMode)
			printf("\r\nTAMES GENERATION MODE\r\n");
		else
			printf("\r\nBENCHMARK MODE\r\n");

		//solve points, show K
		while (1)
		{
			EcInt pk, pk_found;
			EcPoint PntToSolve;

			if (!gRange)
				gRange = 78;
			if (!gDP)
				gDP = 16;

			x32.Set(1);
			x32.ShiftLeft(gRange - 5);
			//generate random pk
			pk.RndBits(gRange);
			pk.Add(x32); //for smooth edges
			PntToSolve = ec.MultiplyG(pk);

			if (!SolvePoint(PntToSolve, gRange, gDP, &pk_found))
			{
				if (!gIsOpsLimit)
					printf("FATAL ERROR: SolvePoint failed\r\n");
				break;
			}
			pk.Sub(x32); //restore
			pk_found.Sub(x32);
			if (!pk_found.IsEqual(pk))
			{
				printf("FATAL ERROR: Found key is wrong!\r\n");
				break;
			}
			TotalOps += PntTotalOps;
			TotalSolved++;
			u64 ops_per_pnt = TotalOps / TotalSolved;
			double K = (double)ops_per_pnt / pow(2.0, gRange / 2.0);
			printf("Points solved: %d, average K: %.3f (with DP and GPU overheads)\r\n", TotalSolved, K);
			//if (TotalSolved >= 100) break; //dbg
		}
	}
label_end:
	for (int i = 0; i < GpuCnt; i++)
		delete GpuKangs[i];
	DeInitEc();
	free(pPntList2);
	free(pPntList);
}

