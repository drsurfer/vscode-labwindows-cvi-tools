#include "testLib.h"
#include <stddef.h>

/* Return the sum of two signed integers without overflow handling. */
int SampleMathAdd(int leftValue, int rightValue)
{
    int totalSum = leftValue + rightValue;
    return totalSum;
}

/* Iterate over inputText until the null terminator and count matches. */
int SampleStringCountChar(const char *inputText, char targetChar)
{
    int matchCount = 0;

    if (inputText == NULL) {
        return 0;
    }

    while (*inputText != '\0') {
        if (*inputText == targetChar) {
            matchCount++;
        }
        inputText++;
    }

    return matchCount;
}
