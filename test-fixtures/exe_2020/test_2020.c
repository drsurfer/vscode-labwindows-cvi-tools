//==============================================================================
//
// Title:       test_2020
// Purpose:     LabWindows/CVI 2020 baseline application derived from test_new_prj.
//
//==============================================================================

#include <ansi_c.h>
#include <cvirte.h>
#include <userint.h>
#include "test_2020.h"
#include "toolbox.h"

static int panelHandle = 0;

int main (int argc, char *argv[])
{
	int error = 0;

	nullChk (InitCVIRTE (0, argv, 0));
	errChk (panelHandle = LoadPanel (0, "test_2020.uir", PANEL));

	errChk (DisplayPanel (panelHandle));
	errChk (RunUserInterface ());

Error:
	if (panelHandle > 0)
		DiscardPanel (panelHandle);
	CloseCVIRTE ();
	return 0;
}

int CVICALLBACK panelCB (int panel, int event, void *callbackData,
		int eventData1, int eventData2)
{
	if (event == EVENT_CLOSE)
		QuitUserInterface (0);
	return 0;
}

int CVICALLBACK controlCB (int panel, int control, int event,
		void *callbackData, int eventData1, int eventData2)
{
	switch (event)
	{
		case EVENT_COMMIT:
			break;
	}
	return 0;
}
