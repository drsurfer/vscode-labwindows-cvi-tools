//==============================================================================
//
// Title:       test
// Purpose:     CVI user-interface application starter.
//
// Generated on: 2026-11-05
//
//==============================================================================

#include <cvirte.h>
#include <userint.h>
#include <utility.h>
#include <string.h>

#include "test.h"

//==============================================================================
// Constants

//==============================================================================
// Types

//==============================================================================
// Static global variables

static int panelHandle = 0;

//==============================================================================
// Static functions

//==============================================================================
// Global variables

//==============================================================================
// Global functions
int CVICALLBACK panelCB (int panel, int event, void *callbackData, int eventData1, int eventData2);

static int checkMacroStatus(const char *macroName, int isDefined)
{
    if (isDefined) {
        DebugPrintf("%-12s : defined\n", macroName);
        return 1;
    } else {
        DebugPrintf("%-12s : not defined\n", macroName);
        return 0;
    }
}

#define SIMBOLO 123


int main (int argc, char *argv[])
{

    int status = 0;
    if (InitCVIRTE (0, argv, 0) == 0)
        return -1;

int definedCount = 0;
#ifdef WIN32
    definedCount += checkMacroStatus("WIN32", 1);
#else
    checkMacroStatus("WIN32", 0);
#endif

#ifdef _WIN32
    definedCount += checkMacroStatus("_WIN32", 1);
#else
    checkMacroStatus("_WIN32", 0);
#endif

#ifdef __WIN32__
    definedCount += checkMacroStatus("__WIN32__", 1);
#else
    checkMacroStatus("__WIN32__", 0);
#endif

#ifdef WIN64
    definedCount += checkMacroStatus("WIN64", 1);
#else
    checkMacroStatus("WIN64", 0);
#endif

#ifdef _WIN64
    definedCount += checkMacroStatus("_WIN64", 1);
#else
    checkMacroStatus("_WIN64", 0);
#endif

#ifdef __WIN64__
    definedCount += checkMacroStatus("__WIN64__", 1);
#else
    checkMacroStatus("__WIN64__", 0);
#endif


    // SetEnableResourceTracking(1);

    // DebugPrintf("CVI DebugPrintf TEST MESSAGE %d\n", 42);

    char *p = malloc(100);
    strcpy(p,"This is a string");
            
    panelHandle = LoadPanel (0, "test.uir", PANEL);
    if (panelHandle < 0)
    {
        status = -2;
        goto Cleanup;
    }

    DisplayPanel (panelHandle);
    RunUserInterface ();

    // free(p);

Cleanup:
    if (panelHandle > 0)
        DiscardPanel (panelHandle);

    CloseCVIRTE ();
    return status;
}


int CVICALLBACK panelCB (int panel, int event, void *callbackData, int eventData1, int eventData2)
{
    (void)panel;
    (void)callbackData;
    (void)eventData1;
    (void)eventData2;

    if (event == EVENT_CLOSE)
        QuitUserInterface (0);

    return 0;
}


int CVICALLBACK controlCB (int panel, int control, int event, void *callbackData, int eventData1, int eventData2)
{
    switch (event) {
        case EVENT_COMMIT:

            break;
    }
    return 0;
}
