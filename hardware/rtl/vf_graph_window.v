module vf_graph_window #(
    parameter WIDTH = 1280,
    parameter HEIGHT = 720
) (
    input wire clk,
    input wire run,
    input wire [3:0] mode,
    input wire [8:0] amount,
    input wire [23:0] src_rgb,
    input wire src_eol,
    input wire src_valid,
    output wire src_ready,
    output reg [23:0] dst_rgb,
    output reg [23:0] dst_center,
    output reg [1:0] dst_marks,
    output wire dst_valid,
    input wire dst_ready
);
    localparam X_BITS = $clog2(WIDTH);
    reg [X_BITS-1:0] x;
    reg [$clog2(HEIGHT+2)-1:0] y;
    reg [7:0] valid;
    wire step = !valid[7] || dst_ready;
    wire synth_row = y >= HEIGHT;
    wire fetch = synth_row || src_valid;
    wire [23:0] in_rgb = synth_row ? 24'd0 : src_rgb;
    assign src_ready = run && step && !synth_row;
    assign dst_valid = valid[7];

    // With the center one row and one column behind the newest tap, the next
    // row's first sample emits the right border. A synthetic row drains the
    // bottom border before the window accepts the next frame.
    wire [3:0] in_flags = {
        (y == 1 && x != 0) || y >= 2,
        x <= 1 || y == 1 || y >= HEIGHT,
        y == 1 && x == 1,
        x == 0
    };

    reg [X_BITS-1:0] x0, x1, x2;
    reg [23:0] rgb0, rgb1;
    reg [14:0] red_luma;
    reg [15:0] green_luma;
    reg [12:0] blue_luma;
    wire [15:0] luma_sum = red_luma + green_luma + blue_luma + 16'd128;
    reg [7:0] luma1;
    reg [31:0] bottom_c;
    reg [3:0] flags0, flags1, flags2;
    reg [2:0] flags3, flags4, flags5, flags6;
    (* ram_style = "block" *) reg [31:0] previous [0:WIDTH-1];
    (* ram_style = "block" *) reg [31:0] older [0:WIDTH-1];
    reg [31:0] top_c, mid_c;
    reg [31:0] top_a, top_b, mid_a, mid_b, bot_a, bot_b;
    reg [23:0] center3, center4, center5, center6;

    always @(posedge clk) begin
        if (run && step && valid[1]) begin
            mid_c <= previous[x1];
            top_c <= older[x1];
        end
        if (run && step && valid[2]) begin
            previous[x2] <= bottom_c;
            older[x2] <= mid_c;
        end
    end

    function [9:0] side_sum;
        input [7:0] a, b, c;
        input weighted;
        begin
            side_sum = {2'b0, a} + {2'b0, b} + {2'b0, c} +
                       (weighted ? {2'b0, b} : 10'd0);
        end
    endfunction

    function [7:0] min3;
        input [7:0] a, b, c;
        reg [7:0] lo;
        begin
            lo = a < b ? a : b;
            min3 = lo < c ? lo : c;
        end
    endfunction

    function [7:0] max3;
        input [7:0] a, b, c;
        reg [7:0] hi;
        begin
            hi = a > b ? a : b;
            max3 = hi > c ? hi : c;
        end
    endfunction

    function [7:0] med3;
        input [7:0] a, b, c;
        reg [7:0] lo, hi;
        begin
            lo = a < b ? a : b;
            hi = a > b ? a : b;
            med3 = c < lo ? lo : c > hi ? hi : c;
        end
    endfunction

    function [7:0] clamp;
        input signed [12:0] v;
        begin
            clamp = v < 0 ? 8'd0 : v > 255 ? 8'd255 : v[7:0];
        end
    endfunction

    reg [9:0] left3, right3, top3, bottom3;
    reg [9:0] cross3;
    reg [7:0] shade3;
    reg signed [10:0] gx4, gy4;
    reg [10:0] abs_x5, abs_y5;
    reg [11:0] magnitude6;
    wire sobel = mode == 3;
    wire edge_mode = mode == 3 || mode == 4 || mode == 5;
    wire gaussian = mode == 1;
    wire [7:0] edge_value = flags6[2] || magnitude6 < {4'b0, amount[7:0]} ? 8'd0 :
                            magnitude6 > 255 ? 8'd255 : magnitude6[7:0];
    wire [23:0] blended_rgb;

    genvar channel;
    generate for (channel = 0; channel < 3; channel = channel + 1) begin : rgb_channel
        localparam BITS = 16 - 8 * channel;
        wire [7:0] nw = top_a[BITS +: 8], n = top_b[BITS +: 8], ne = top_c[BITS +: 8];
        wire [7:0] w = mid_a[BITS +: 8], c = mid_b[BITS +: 8], e = mid_c[BITS +: 8];
        wire [7:0] sw = bot_a[BITS +: 8], s = bot_b[BITS +: 8], se = bottom_c[BITS +: 8];
        reg [7:0] mid_lo3, mid_md3, mid_hi3;
        reg [7:0] top_lo3, top_md3, top_hi3;
        reg [7:0] bot_lo3, bot_md3, bot_hi3;
        reg [7:0] lo4, md4, hi4;
        reg [7:0] median5, limited5;
        reg [9:0] row0_sum3, row1_sum3, row2_sum3, cross_sum3;
        reg signed [9:0] diag3;
        reg signed [12:0] signed4;
        reg [11:0] total4, gaussian5;
        reg [21:0] mean_product5;
        reg signed [18:0] change6;
        wire [7:0] filtered5 = mode == 8 ? median5 :
                               mode == 1 ? gaussian5[11:4] :
                               mode == 2 ? mean_product5[21:14] : limited5;
        wire signed [8:0] delta5 = $signed({1'b0, filtered5}) -
                                  $signed({1'b0, center5[BITS +: 8]});
        wire signed [18:0] blended = $signed({3'b0, center6[BITS +: 8], 8'd128}) + change6;
        assign blended_rgb[BITS +: 8] = blended[15:8];

        always @(posedge clk) if (step) begin
            row0_sum3 <= side_sum(nw, n, ne, gaussian);
            row1_sum3 <= side_sum(w, c, e, gaussian);
            row2_sum3 <= side_sum(sw, s, se, gaussian);
            cross_sum3 <= {2'b0, n} + {2'b0, w} + {2'b0, e} + {2'b0, s};
            diag3 <= $signed({2'b0, se}) - $signed({2'b0, nw}) + 10'sd128;
            {top_lo3, top_md3, top_hi3} <= {min3(nw, n, ne), med3(nw, n, ne), max3(nw, n, ne)};
            {mid_lo3, mid_md3, mid_hi3} <= {min3(w, c, e), med3(w, c, e), max3(w, c, e)};
            {bot_lo3, bot_md3, bot_hi3} <= {min3(sw, s, se), med3(sw, s, se), max3(sw, s, se)};

            lo4 <= max3(top_lo3, mid_lo3, bot_lo3);
            md4 <= med3(top_md3, mid_md3, bot_md3);
            hi4 <= min3(top_hi3, mid_hi3, bot_hi3);
            total4 <= {2'b0, row0_sum3} + {2'b0, row1_sum3} + {2'b0, row2_sum3}
                      + (gaussian ? {2'b0, row1_sum3} : 12'd0);
            signed4 <= mode == 7 ? diag3 :
                       $signed({3'b0, center3[BITS +: 8], 2'b0}) +
                       $signed({5'b0, center3[BITS +: 8]}) - $signed({3'b0, cross_sum3});

            median5 <= med3(lo4, md4, hi4);
            limited5 <= clamp(signed4);
            gaussian5 <= total4 + 12'd8;
            // floor(n * 1821 / 16384) equals floor(n / 9) for 0 <= n <= 2299.
            mean_product5 <= (total4 + 12'd4) * 11'd1821;
            change6 <= delta5 * $signed({1'b0, amount});
        end
    end endgenerate

    always @(posedge clk) begin
        if (!run) begin
            x <= 0;
            y <= 0;
            valid <= 0;
        end else if (step) begin
            if (fetch) begin
                if (y == HEIGHT + 1) begin
                    x <= 0;
                    y <= 0;
                end else if (synth_row ? x == WIDTH - 1 : src_eol) begin
                    x <= 0;
                    y <= y + 1'b1;
                end else begin
                    x <= x + 1'b1;
                end
            end
            valid <= {valid[6:3], valid[2] && flags2[3], valid[1:0], fetch};
            red_luma <= 15'd77 * in_rgb[23:16];
            green_luma <= 16'd150 * in_rgb[15:8];
            blue_luma <= 13'd29 * in_rgb[7:0];
            {x0, flags0, rgb0} <= {x, in_flags, in_rgb};
            {x1, flags1, rgb1, luma1} <= {x0, flags0, rgb0, luma_sum[15:8]};
            {x2, flags2, bottom_c} <= {x1, flags1, luma1, rgb1};

            if (valid[2]) begin
                {top_a, top_b} <= {top_b, top_c};
                {mid_a, mid_b} <= {mid_b, mid_c};
                {bot_a, bot_b} <= {bot_b, bottom_c};
            end
            left3 <= side_sum(top_a[31:24], mid_a[31:24], bot_a[31:24], sobel);
            right3 <= side_sum(top_c[31:24], mid_c[31:24], bottom_c[31:24], sobel);
            top3 <= side_sum(top_a[31:24], top_b[31:24], top_c[31:24], sobel);
            bottom3 <= side_sum(bot_a[31:24], bot_b[31:24], bottom_c[31:24], sobel);
            cross3 <= {2'b0, top_b[31:24]} + {2'b0, mid_a[31:24]} +
                      {2'b0, mid_c[31:24]} + {2'b0, bot_b[31:24]};
            shade3 <= mid_b[31:24];
            center3 <= mid_b[23:0];
            flags3 <= flags2[2:0];

            gx4 <= mode == 5 ? $signed({1'b0, shade3, 2'b0}) - $signed({1'b0, cross3}) :
                               $signed({1'b0, right3}) - $signed({1'b0, left3});
            gy4 <= mode == 5 ? 11'd0 : $signed({1'b0, bottom3}) - $signed({1'b0, top3});
            {center4, flags4} <= {center3, flags3};
            abs_x5 <= gx4[10] ? -gx4 : gx4;
            abs_y5 <= gy4[10] ? -gy4 : gy4;
            {center5, flags5} <= {center4, flags4};
            magnitude6 <= {1'b0, abs_x5} + {1'b0, abs_y5};
            {center6, flags6} <= {center5, flags5};

            dst_center <= center6;
            dst_marks <= flags6[1:0];
            dst_rgb <= edge_mode ? {3{edge_value}} :
                       mode == 0 || flags6[2] ? center6 : blended_rgb;
        end
    end
endmodule
