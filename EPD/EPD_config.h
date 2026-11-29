#ifndef __EPD_CONFIG_H__
#define __EPD_CONFIG_H__
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "app_config.h"
#if FILESYSTEM_ENABLED
#include "lfs_defines.h"
#endif

typedef enum {
    GALLERY_MODE_SEQ = 0,
    GALLERY_MODE_FIXED = 1,
    GALLERY_MODE_RANDOM = 2,
} gallery_mode_t;

typedef struct {
    uint8_t mosi_pin;
    uint8_t sclk_pin;
    uint8_t cs_pin;
    uint8_t dc_pin;
    uint8_t rst_pin;
    uint8_t busy_pin;
    uint8_t bs_pin;
    uint8_t model_id;
    uint8_t wakeup_pin;
    uint8_t led_pin;
    uint8_t en_pin;
    uint8_t display_mode;
    uint8_t week_start;
    uint8_t gallery_mode;
#if FILESYSTEM_ENABLED
    char gallery_image[LFS_NAME_MAX + 1];
#endif
} epd_config_t;

#define EPD_CONFIG_SIZE (sizeof(epd_config_t) / sizeof(uint8_t))
#if FILESYSTEM_ENABLED // no need to send gallery image name
#define EPD_CONFIG_NOTIFY_SIZE ((uint16_t)offsetof(epd_config_t, gallery_image))
#else
#define EPD_CONFIG_NOTIFY_SIZE ((uint16_t)sizeof(epd_config_t))
#endif

void epd_config_init(epd_config_t* cfg);
void epd_config_read(epd_config_t* cfg);
void epd_config_write(epd_config_t* cfg);
void epd_config_clear(epd_config_t* cfg);
bool epd_config_empty(epd_config_t* cfg);

#endif
