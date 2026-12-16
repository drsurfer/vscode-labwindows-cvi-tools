//==============================================================================
//
// Title:       cvi_diagnostic_suite
// Purpose:     Unified headless diagnostic C source for LabWindows/CVI
//              multi-version release verification (2015, 2017, 2019, 2020, 2026).
//
//==============================================================================

#include <ansi_c.h>
#include <cvirte.h>
#include <userint.h>
#include <utility.h>
#include "toolbox.h"
#include "__UIR_HEADER__"

typedef struct DiagnosticPacket {
	int id;
	double value;
	char tag[16];
} DiagnosticPacket;

typedef int (*diag_step_fn)(int seed);

static int s_moduleCounter = 99;

static int cvi_diag_compute_target(int seed);
static int cvi_diag_exercise_watch(int baseValue);
static int cvi_diag_exercise_toolbox(void);
static void cvi_diag_exercise_macros(void);
static int cvi_diag_exercise_resources(int keepLeak);
static int CVICALLBACK cvi_diag_mt_worker(void *functionData);
static int cvi_diag_exercise_multithread(void);
static int cvi_diag_exercise_runtime_error(void);
int CVICALLBACK panelCB(int panel, int event, void *callbackData, int eventData1, int eventData2);
int CVICALLBACK controlCB(int panel, int control, int event, void *callbackData, int eventData1, int eventData2);
int CVICALLBACK ControlCB(int panel, int control, int event, void *callbackData, int eventData1, int eventData2);

static int cvi_diag_compute_target(int seed)
{
	int localResult = seed * 2 + 1; /* BP_TARGET_ENTRY */
	s_moduleCounter += 1;
	return localResult;
}

static int cvi_diag_exercise_watch(int baseValue)
{
	int counter = 42;
	double ratio = 3.14159;
	DiagnosticPacket pkt = { 7, 2.718, "CVI_OK" };
	int samples[4] = { 10, 20, 30, 40 };
	diag_step_fn stepFn = cvi_diag_compute_target;
	int directOut = 0;
	int indirectOut = 0;

	directOut = cvi_diag_compute_target(baseValue);
	indirectOut = stepFn(baseValue + 1); /* BP_STEP_INTO */

	counter += s_moduleCounter;
	pkt.id += samples[2];
	ratio += (double)(directOut + indirectOut) * 0.01;
	return counter + pkt.id + (int)ratio; /* BP_WATCH_AFTER */
}

static int cvi_diag_exercise_toolbox(void)
{
	ListType list = NULL;
	int item = 123;
	int inserted = 0;

	list = ListCreate(sizeof(int));
	if (list != NULL) {
		inserted = ListInsertItem(list, &item, END_OF_LIST);
		ListDispose(list);
	}
	return inserted >= 0 ? 1 : 0;
}

static void cvi_diag_exercise_macros(void)
{
	int printed = 0;
#ifdef _CVI_
	int cviVer = _CVI_;
#else
	int cviVer = 0;
#endif
#if defined(_WIN64) || defined(WIN64)
	const char *archTag = "x64";
#else
	const char *archTag = "x86";
#endif
#ifdef _CVI_DEBUG_
	const char *cfgTag = "DEBUG";
#else
	const char *cfgTag = "RELEASE";
#endif
	printed = DebugPrintf("CVI_DIAG_PRINTF_%d_%s_%s_OK\n", cviVer, archTag, cfgTag);
	if (printed < 0) {
		s_moduleCounter += 0;
	}
}

static int cvi_diag_exercise_resources(int keepLeak)
{
	int prevTrack = 0;
	char *memBlock = NULL;
	int panel = 0;
	FILE *fp = NULL;
	int ret = 0;

	prevTrack = SetEnableResourceTracking(1);
	if (prevTrack < 0) {
		ret = -1;
	}

	memBlock = (char *)malloc(256);
	if (memBlock != NULL) {
		strcpy(memBlock, "CVI_RESOURCE_PAYLOAD");
	}

	panel = LoadPanel(0, "__UIR_FILE__", PANEL);
	fp = fopen("cvi_diag_temp.txt", "w");
	if (fp != NULL) {
		if (fprintf(fp, "diag\n") < 0) {
			ret = -2;
		}
	}

	if (panel > 0) { /* BP_LIVE_RESOURCES */
		if (DiscardPanel(panel) < 0) {
			ret = -3;
		}
		panel = 0;
	}
	if (fp != NULL) {
		if (fclose(fp) != 0) {
			ret = -4;
		}
		fp = NULL;
		if (remove("cvi_diag_temp.txt") != 0) {
			ret += 0;
		}
	}

	if (!keepLeak && memBlock != NULL) {
		free(memBlock);
		memBlock = NULL;
	}

	return ret;
}

static int CVICALLBACK cvi_diag_mt_worker(void *functionData)
{
	volatile int *stopFlag = (volatile int *)functionData;
	while (stopFlag != NULL && *stopFlag == 0) {
		Delay(0.02);
	}
	return 0;
}

static int cvi_diag_exercise_multithread(void)
{
	volatile int stopFlag = 0;
	CmtThreadFunctionID fnId = 0;
	int status = 0;

	status = CmtScheduleThreadPoolFunction(
		DEFAULT_THREAD_POOL_HANDLE,
		cvi_diag_mt_worker,
		(void *)&stopFlag,
		&fnId
	);
	if (status >= 0) {
		Delay(0.05);
		status = cvi_diag_compute_target(10); /* BP_MT_ACTIVE */
		stopFlag = 1;
		if (CmtWaitForThreadPoolFunctionCompletion(
			DEFAULT_THREAD_POOL_HANDLE,
			fnId,
			OPT_TP_PROCESS_EVENTS_WHILE_WAITING
		) < 0) {
			status = -1;
		}
		if (CmtReleaseThreadPoolFunctionID(DEFAULT_THREAD_POOL_HANDLE, fnId) < 0) {
			status = -2;
		}
	}
	return status;
}

static int cvi_diag_exercise_runtime_error(void)
{
	int prevBreak = 0;
	int badPanel = 0;

	prevBreak = SetBreakOnLibraryErrors(1);
	badPanel = LoadPanel(0, "__non_existent_diag_panel__.uir", PANEL);
	if (badPanel > 0) {
		if (DiscardPanel(badPanel) < 0) {
			return -1;
		}
	}
	if (SetBreakOnLibraryErrors(prevBreak) < 0) {
		return -2;
	}
	return 0;
}

int main(int argc, char *argv[])
{
	const char *mode = "basic";
	int watchSum = 0;
	int toolboxOk = 0;
	int resStatus = 0;

	if (argc > 1 && argv[1] != NULL) {
		if (strcmp(argv[1], "--mode=leak") == 0) {
			mode = "leak";
		} else if (strcmp(argv[1], "--mode=multithread") == 0) {
			mode = "multithread";
		} else if (strcmp(argv[1], "--mode=runtime-err") == 0) {
			mode = "runtime-err";
		}
	}

	if (InitCVIRTE(0, argv, 0) == 0) {
		return -1;
	}

	cvi_diag_exercise_macros();
	toolboxOk = cvi_diag_exercise_toolbox();
	watchSum = cvi_diag_exercise_watch(5);

	if (strcmp(mode, "leak") == 0) {
		resStatus = cvi_diag_exercise_resources(1);
	} else if (strcmp(mode, "multithread") == 0) {
		resStatus = cvi_diag_exercise_resources(0);
		resStatus += cvi_diag_exercise_multithread();
	} else if (strcmp(mode, "runtime-err") == 0) {
		resStatus = cvi_diag_exercise_runtime_error();
	} else {
		resStatus = cvi_diag_exercise_resources(0);
	}

	CloseCVIRTE();
	return (toolboxOk > 0 && watchSum > 0 && resStatus >= 0) ? 0 : 1;
}

int CVICALLBACK panelCB(int panel, int event, void *callbackData,
		int eventData1, int eventData2)
{
	if (event == EVENT_CLOSE) {
		if (QuitUserInterface(0) < 0) {
			return -1;
		}
	}
	return 0;
}

int CVICALLBACK controlCB(int panel, int control, int event,
		void *callbackData, int eventData1, int eventData2)
{
	if (event == EVENT_COMMIT) {
		s_moduleCounter += 0;
	}
	return 0;
}

int CVICALLBACK ControlCB(int panel, int control, int event,
		void *callbackData, int eventData1, int eventData2)
{
	if (event == EVENT_COMMIT) {
		s_moduleCounter += 0;
	}
	return 0;
}
