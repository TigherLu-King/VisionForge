#include "netif/xtopology.h"
#include "xparameters.h"

int xtopology_n_emacs = 1;
struct xtopology_t xtopology[] = {
    { .emac_baseaddr = XPAR_XEMACPS_0_BASEADDR, .emac_type = xemac_type_emacps },
    { 0 }
};
