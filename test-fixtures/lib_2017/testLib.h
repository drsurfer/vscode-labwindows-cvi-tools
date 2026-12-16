#ifndef SAMPLE_LIB_H
#define SAMPLE_LIB_H

#ifdef __cplusplus
extern "C" {
#endif

/* Add two integer values and return their sum. */
int SampleMathAdd(int leftValue, int rightValue);

/* Count occurrences of targetChar inside a null-terminated string. */
int SampleStringCountChar(const char *inputText, char targetChar);

#ifdef __cplusplus
}
#endif

#endif /* SAMPLE_LIB_H */