// CPU port of RCKangaroo's reference kernels (RCGpuCore.cu: KernelGen, KernelA,
// KernelB, KernelC), statement by statement, over the same device memory
// layout. Field arithmetic goes through RCKangaroo's own EcInt (Ec.cpp).
// Lets the kangaroo-pool fork's unmodified host code run on any machine.
// Test-only; the real build compiles RCGpuCore.cu with nvcc instead.

#include <cstring>
#include <thread>
#include <vector>
#include <algorithm>
#include <mutex>
#include "defs.h"
#include "Ec.h"
#include "cuda_runtime.h"

static u64 g_jmp2_table[8 * JMP_CNT];
static std::mutex g_atomic;

// ---- field ops on u64[4], mod P ----
static inline void ld(EcInt& e, const u64* v) { e.data[0] = v[0]; e.data[1] = v[1]; e.data[2] = v[2]; e.data[3] = v[3]; e.data[4] = 0; }
static inline void st(u64* v, EcInt& e) { v[0] = e.data[0]; v[1] = e.data[1]; v[2] = e.data[2]; v[3] = e.data[3]; }
static inline void cp4(u64* d, const u64* s) { d[0] = s[0]; d[1] = s[1]; d[2] = s[2]; d[3] = s[3]; }
static void SubModP(u64* r, const u64* a, const u64* b) { EcInt x, y; ld(x, a); ld(y, b); x.SubModP(y); st(r, x); }
static void MulModP(u64* r, const u64* a, const u64* b) { EcInt x, y; ld(x, a); ld(y, b); x.MulModP(y); st(r, x); }
static void SqrModP(u64* r, const u64* a) { MulModP(r, a, a); }
static void NegModP(u64* r) { EcInt x; ld(x, r); x.NegModP(); st(r, x); }
static void InvModP(u64* r) { EcInt x; ld(x, r); x.InvModP(); st(r, x); }

static void Add192to192(u64* r, const u64* v)
{
	unsigned __int128 s = (unsigned __int128)r[0] + v[0]; r[0] = (u64)s;
	s = (s >> 64) + r[1] + v[1]; r[1] = (u64)s;
	r[2] = r[2] + v[2] + (u64)(s >> 64);
}
static void Sub192from192(u64* r, const u64* v)
{
	unsigned __int128 s = (unsigned __int128)r[0] - v[0]; r[0] = (u64)s;
	u64 b = (u64)(s >> 64) & 1;
	s = (unsigned __int128)r[1] - v[1] - b; r[1] = (u64)s;
	b = (u64)(s >> 64) & 1;
	r[2] = r[2] - v[2] - b;
}

// parallel over the (block, thread) grid; kernels A and Gen have no cross-thread writes
static void ParallelGrid(u32 blocks, void (*fn)(const TKparams&, u32, u32, const u64*), const TKparams& Kp, const u64* aux)
{
	u32 total = blocks * BLOCK_SIZE;
	u32 nthr = std::max(1u, std::min(std::thread::hardware_concurrency(), 64u));
	std::vector<std::thread> pool;
	for (u32 w = 0; w < nthr; w++)
		pool.emplace_back([=, &Kp]() {
			for (u32 i = w; i < total; i += nthr)
				fn(Kp, i / BLOCK_SIZE, i % BLOCK_SIZE, aux);
		});
	for (auto& t : pool) t.join();
}

#define GRP(ptr, group) ((ptr) + (u64)BLOCK_SIZE * 4 * Kp.BlockCnt * (group))

///////////////////////////////////////////////////////////////////////////////

static void KernelA_cpu(const TKparams& Kp, u32 BLOCK_X, u32 THREAD_X, const u64* jmp1_table)
{
	u64 PartStride = PNT_GROUP_CNT * ((u64)Kp.BlockCnt * 256 * 32);
	u64* L2x = Kp.L2 + 4 * (THREAD_X + BLOCK_SIZE * BLOCK_X);
	u64* L2y = L2x + PartStride / 8;
	u64* L2s = L2y + PartStride / 8;
	u16* jlist = (u16*)(Kp.JumpsList + (u64)BLOCK_X * (STEP_CNT + MD_LEN) * PNT_GROUP_CNT * BLOCK_SIZE / 4);
	jlist += THREAD_X;
	u64* x_last0 = Kp.LastPnts + 4 * (THREAD_X + BLOCK_SIZE * BLOCK_X);
	u64* y_last0 = x_last0 + PartStride / 8;

	u64 x[4], y[4], tmp[4], tmp2[4];
	u32 jmp_ind;
	u32 L1S2 = Kp.L1S2[BLOCK_X * BLOCK_SIZE + THREAD_X];

	for (int step_ind = 0; step_ind < STEP_CNT; step_ind++)
	{
		u64 inverse[4];
		const u64* jmp_table;
		u64 jmp_x[4], jmp_y[4];

		cp4(x, GRP(L2x, 0));
		jmp_ind = x[0] % JMP_CNT;
		jmp_table = ((L1S2 >> 0) & 1) ? g_jmp2_table : jmp1_table;
		cp4(jmp_x, jmp_table + 8 * jmp_ind);
		SubModP(inverse, x, jmp_x);
		cp4(GRP(L2s, 0), inverse);
		for (int group = 1; group < PNT_GROUP_CNT; group++)
		{
			cp4(x, GRP(L2x, group));
			jmp_ind = x[0] % JMP_CNT;
			jmp_table = ((L1S2 >> group) & 1) ? g_jmp2_table : jmp1_table;
			cp4(jmp_x, jmp_table + 8 * jmp_ind);
			SubModP(tmp, x, jmp_x);
			MulModP(inverse, inverse, tmp);
			cp4(GRP(L2s, group), inverse);
		}

		InvModP(inverse);
		for (int group = PNT_GROUP_CNT - 1; group >= 0; group--)
		{
			u64 x0[4], y0[4], dxs[4];
			cp4(x0, GRP(L2x, group));
			cp4(y0, GRP(L2y, group));
			jmp_ind = x0[0] % JMP_CNT;
			jmp_table = ((L1S2 >> group) & 1) ? g_jmp2_table : jmp1_table;
			cp4(jmp_x, jmp_table + 8 * jmp_ind);
			cp4(jmp_y, jmp_table + 8 * jmp_ind + 4);
			u32 inv_flag = (u32)y0[0] & 1;
			if (inv_flag)
			{
				jmp_ind |= INV_FLAG;
				NegModP(jmp_y);
			}
			if (group)
			{
				cp4(tmp, GRP(L2s, group - 1));
				SubModP(tmp2, x0, jmp_x);
				MulModP(dxs, tmp, inverse);
				MulModP(inverse, inverse, tmp2);
			}
			else
				cp4(dxs, inverse);

			SubModP(tmp2, y0, jmp_y);
			MulModP(tmp, tmp2, dxs);
			SqrModP(tmp2, tmp);

			SubModP(x, tmp2, jmp_x);
			SubModP(x, x, x0);
			cp4(GRP(L2x, group), x);

			SubModP(y, x0, x);
			MulModP(y, y, tmp);
			SubModP(y, y, y0);
			cp4(GRP(L2y, group), y);

			if (((L1S2 >> group) & 1) == 0)
			{
				u32 jmp_next = x[0] % JMP_CNT;
				jmp_next |= ((u32)y[0] & 1) ? 0 : INV_FLAG;
				L1S2 |= (jmp_ind == jmp_next) ? (1u << group) : 0;
			}
			else
			{
				L1S2 &= ~(1u << group);
				jmp_ind |= JMP2_FLAG;
			}

			if ((((u32*)x)[7] & Kp.dp_mask) == 0)
			{
				u32 kang_ind = (THREAD_X + BLOCK_X * BLOCK_SIZE) + group * (Kp.BlockCnt * BLOCK_SIZE);
				u32 ind = Kp.DPTable[kang_ind]++;
				ind = std::min(ind, (u32)DPTABLE_MAX_CNT - 1);
				memcpy(Kp.DPTable + Kp.KangCnt + (kang_ind * DPTABLE_MAX_CNT + ind) * 4, x, 16);
				jmp_ind |= DP_FLAG;
			}

			jlist[group * 256] = (u16)jmp_ind;

			if (step_ind + MD_LEN >= STEP_CNT)
			{
				int n = step_ind + MD_LEN - STEP_CNT;
				u64* x_last = x_last0 + n * 2 * PartStride / 8;
				u64* y_last = y_last0 + n * 2 * PartStride / 8;
				cp4(GRP(x_last, group), x);
				cp4(GRP(y_last, group), y);
			}
		}
		jlist += PNT_GROUP_CNT * BLOCK_SIZE;
	}
	Kp.L1S2[BLOCK_X * BLOCK_SIZE + THREAD_X] = L1S2;
}

///////////////////////////////////////////////////////////////////////////////

static void BuildDP(const TKparams& Kp, u32 kang_ind, u64* d)
{
	std::lock_guard<std::mutex> lk(g_atomic);
	int ind = (int)Kp.DPTable[kang_ind];
	Kp.DPTable[kang_ind] += 0x10000;
	ind >>= 16;
	if (ind >= DPTABLE_MAX_CNT)
		return;
	u32* rx = Kp.DPTable + Kp.KangCnt + (kang_ind * DPTABLE_MAX_CNT + ind) * 4;
	u32 pos = Kp.DPs_out[0]++;
	pos = std::min(pos, (u32)MAX_DP_CNT - 1);
	u32* DPs = Kp.DPs_out + 4 + pos * GPU_DP_SIZE / 4;
	memcpy(DPs, rx, 16);
	memcpy(DPs + 4, d, 16);
	memcpy(DPs + 8, d + 2, 8);
	DPs[10] = kang_ind;
}

static bool ProcessJumpDistance(u32 step_ind, u32 d_cur, u64* d, u32 kang_ind, const u64* jmp_d, const TKparams& Kp, u64* table, u32* cur_ind, u8 iter)
{
	u64 jmp[3];
	jmp[0] = jmp_d[2 * (d_cur & JMP_MASK_ADV) + 0];
	jmp[1] = jmp_d[2 * (d_cur & JMP_MASK_ADV) + 1];
	jmp[2] = *(jmp_d + (d_cur & JMP_MASK_ADV) + 8 * JMP_CNT);

	Add192to192(d, jmp);

	int found_ind = iter + MD_LEN - 4;
	while (1)
	{
		if (table[found_ind % MD_LEN] == d[0])
			break;
		found_ind -= 2;
		if (table[found_ind % MD_LEN] == d[0])
			break;
		found_ind -= 2;
		if (table[found_ind % MD_LEN] == d[0])
			break;
		found_ind = iter;
		if (table[found_ind] == d[0])
			break;
		found_ind = -1;
		break;
	}

	table[iter] = d[0];
	*cur_ind = (iter + 1) % MD_LEN;

	if (d_cur & DP_FLAG)
		BuildDP(Kp, kang_ind, d);

	if (found_ind < 0)
		return false;

	u32 LoopSize = (iter + MD_LEN - found_ind) % MD_LEN;
	if (!LoopSize)
		LoopSize = MD_LEN;
	std::lock_guard<std::mutex> lk(g_atomic);
	Kp.dbg_buf[LoopSize]++;
	u32 ind_LastPnts = MD_LEN - 1 - ((STEP_CNT - 1 - step_ind) % LoopSize);
	u32 ind = Kp.LoopedKangs[0]++;
	Kp.LoopedKangs[2 + ind] = kang_ind | (ind_LastPnts << 28);
	return true;
}

static void KernelB_cpu(const TKparams& Kp, u32 BLOCK_X, u32 THREAD_X, const u64*)
{
	const u64* jmp_d = Kp.JmpDists12; // the kernel's LDS copy is byte-identical
	u32* jlist0 = (u32*)(Kp.JumpsList + (u64)BLOCK_X * (STEP_CNT + MD_LEN) * PNT_GROUP_CNT * BLOCK_SIZE / 4);
	u64 RegsA[MD_LEN], RegsB[MD_LEN];

	for (u32 gr_ind2 = 0; gr_ind2 < PNT_GROUP_CNT / 2; gr_ind2++)
	{
		u64 base = (u64)MD_LEN * BLOCK_SIZE * PNT_GROUP_CNT * BLOCK_X + 2ull * MD_LEN * BLOCK_SIZE * gr_ind2;
		for (int i = 0; i < MD_LEN; i++)
		{
			RegsA[i] = Kp.LoopTable[base + i * BLOCK_SIZE + THREAD_X];
			RegsB[i] = Kp.LoopTable[base + (i + MD_LEN) * BLOCK_SIZE + THREAD_X];
		}
		u32 cur_indA = 0, cur_indB = 0;
		u32* jlist = jlist0 + gr_ind2 * BLOCK_SIZE;

		u32 tind = (THREAD_X + gr_ind2 * BLOCK_SIZE);
		u32 thr_ind = (2 * tind) % 256;
		u32 gr_ind = tind / 128;
		u32 kang_ind = (BLOCK_X * BLOCK_SIZE + thr_ind) + gr_ind * (Kp.BlockCnt * BLOCK_SIZE);
		u32 kang_ind2 = kang_ind + 1;

		u64 dA[3], dB[3];
		memcpy(dA, Kp.dists + kang_ind * 4, 24);
		memcpy(dB, Kp.dists + kang_ind2 * 4, 24);

		bool LoopedA = false, LoopedB = false;
		u32 step_ind = 0;
		while (step_ind < STEP_CNT)
		{
			for (int iter = 0; iter < MD_LEN; iter++) // DO_ITER(0..9)
			{
				u32 cur_dAB = jlist[THREAD_X];
				u16 cur_dA = cur_dAB & 0xFFFF;
				u16 cur_dB = cur_dAB >> 16;
				if (!LoopedA)
					LoopedA = ProcessJumpDistance(step_ind, cur_dA, dA, kang_ind, jmp_d, Kp, RegsA, &cur_indA, (u8)iter);
				if (!LoopedB)
					LoopedB = ProcessJumpDistance(step_ind, cur_dB, dB, kang_ind2, jmp_d, Kp, RegsB, &cur_indB, (u8)iter);
				jlist += BLOCK_SIZE * PNT_GROUP_CNT / 2;
				step_ind++;
			}
		}

		memcpy(Kp.dists + kang_ind * 4, dA, 24);
		memcpy(Kp.dists + kang_ind2 * 4, dB, 24);
		for (int i = 0; i < MD_LEN; i++)
		{
			int ind = (i + MD_LEN - cur_indA) % MD_LEN;
			Kp.LoopTable[base + ind * BLOCK_SIZE + THREAD_X] = RegsA[i];
			ind = (i + MD_LEN - cur_indB) % MD_LEN;
			Kp.LoopTable[base + (ind + MD_LEN) * BLOCK_SIZE + THREAD_X] = RegsB[i];
		}
	}
}

///////////////////////////////////////////////////////////////////////////////

static void KernelC_cpu(const TKparams& Kp)
{
	u64 PartStride = PNT_GROUP_CNT * ((u64)Kp.BlockCnt * 256 * 32);
	const u64* jmp3_table = Kp.Jumps3;
	while (1)
	{
		u32 ind = Kp.LoopedKangs[1]++;
		if (ind >= Kp.LoopedKangs[0])
			break;
		u32 kang_ind = Kp.LoopedKangs[2 + ind] & 0x0FFFFFFF;
		u32 last_ind = Kp.LoopedKangs[2 + ind] >> 28;

		u64 x0[4], x[4], y0[4], y[4], jmp_x[4], jmp_y[4], inverse[4], tmp[4], tmp2[4];
		u64* x_last0 = Kp.LastPnts + 4 * kang_ind;
		u64* y_last0 = x_last0 + PartStride / 8;
		u64* x_last = x_last0 + last_ind * 2 * PartStride / 8;
		u64* y_last = y_last0 + last_ind * 2 * PartStride / 8;
		cp4(x0, x_last);
		cp4(y0, y_last);

		u32 jmp_ind = x0[0] % JMP_CNT;
		cp4(jmp_x, jmp3_table + 12 * jmp_ind);
		cp4(jmp_y, jmp3_table + 12 * jmp_ind + 4);
		SubModP(inverse, x0, jmp_x);
		InvModP(inverse);

		u32 inv_flag = y0[0] & 1;
		if (inv_flag)
			NegModP(jmp_y);

		SubModP(tmp, y0, jmp_y);
		MulModP(tmp2, tmp, inverse);
		SqrModP(tmp, tmp2);

		SubModP(x, tmp, jmp_x);
		SubModP(x, x, x0);
		SubModP(y, x0, x);
		MulModP(y, y, tmp2);
		SubModP(y, y, y0);

		cp4(Kp.L2 + 4 * kang_ind, x);
		cp4(Kp.L2 + 4 * kang_ind + PartStride / 8, y);

		u64 d[3];
		memcpy(d, Kp.dists + kang_ind * 4, 24);
		if (inv_flag)
			Sub192from192(d, jmp3_table + 12 * jmp_ind + 8);
		else
			Add192to192(d, jmp3_table + 12 * jmp_ind + 8);
		memcpy(Kp.dists + kang_ind * 4, d, 24);
	}
}

///////////////////////////////////////////////////////////////////////////////

static void KernelGen_cpu(const TKparams& Kp, u32 BLOCK_X, u32 THREAD_X, const u64*)
{
	u64 PartStride = PNT_GROUP_CNT * ((u64)Kp.BlockCnt * 256 * 32);
	u64* L2x = Kp.L2 + 4 * (THREAD_X + BLOCK_SIZE * BLOCK_X);
	u64* L2y = L2x + PartStride / 8;
	u64* L2d = L2y + PartStride / 8;

	for (u32 group = 0; group < PNT_GROUP_CNT; group++)
	{
		u32 kang_ind = THREAD_X + BLOCK_X * BLOCK_SIZE + group * (BLOCK_SIZE * Kp.BlockCnt);
		const u64* d = GRP(L2d, group);
		if (!d[0] && !d[1] && !d[2])
			continue; //error, as on the GPU
		EcInt k;
		k.SetZero();
		k.data[0] = d[0]; k.data[1] = d[1]; k.data[2] = d[2]; // the GPU reads 192 bits only
		EcPoint p = Ec::MultiplyG(k);
		if (!Kp.IsGenMode && kang_ind >= Kp.KangCnt / 3)
		{
			EcPoint w;
			ld(w.x, GRP(L2x, group));
			ld(w.y, GRP(L2y, group));
			p = Ec::AddPoints(p, w);
		}
		st(GRP(L2x, group), p.x);
		st(GRP(L2y, group), p.y);
	}
}

///////////////////////////////////////////////////////////////////////////////
// launchers with the signatures GpuKang.cpp expects

void CallGpuKernelGen(TKparams Kparams)
{
	ParallelGrid(Kparams.BlockCnt, KernelGen_cpu, Kparams, nullptr);
}

void CallGpuKernelA(TKparams Kparams)
{
	static u64 jmp1_table[8 * JMP_CNT]; // the kernel's LDS: x and y of table 1
	for (int i = 0; i < JMP_CNT; i++)
		memcpy(jmp1_table + 8 * i, Kparams.Jumps1 + 12 * i, 64);
	ParallelGrid(Kparams.BlockCnt, KernelA_cpu, Kparams, jmp1_table);
}

void CallGpuKernelB(TKparams Kparams)
{
	ParallelGrid(Kparams.BlockCnt, KernelB_cpu, Kparams, nullptr);
}

void CallGpuKernelC(TKparams Kparams)
{
	KernelC_cpu(Kparams);
}

cudaError_t cuSetGpuParams(TKparams Kparams, u64* _jmp2_table)
{
	(void)Kparams;
	memcpy(g_jmp2_table, _jmp2_table, JMP_CNT * 64);
	return cudaSuccess;
}
