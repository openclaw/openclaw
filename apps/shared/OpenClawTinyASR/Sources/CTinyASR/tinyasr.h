#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct tinyasr_models tinyasr_models;
typedef struct tinyasr_session tinyasr_session;

tinyasr_models *tinyasr_load_file(const char *asr_path, const char *vad_path, char *err, size_t err_len);
void tinyasr_free(tinyasr_models *models);
void tinyasr_set_threads(tinyasr_models *models, uint32_t threads);

tinyasr_session *tinyasr_session_new(const tinyasr_models *models, const char *lang, double (*clock)(void),
                                     uint32_t beam, int low_cpu, char *err, size_t err_len);
void tinyasr_session_set_context(tinyasr_session *session, const char *title, const char *description,
                                 const char *caption, float score);
const char *tinyasr_session_push(tinyasr_session *session, const float *pcm, size_t count);
const char *tinyasr_session_finish(tinyasr_session *session);
void tinyasr_session_free(tinyasr_session *session);
