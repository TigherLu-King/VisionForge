module vf_graph_pixel #(
    parameter LUT_BASE = 1,
    parameter COMIC = 0
) (
    input wire clk,
    input wire run,
    input wire [3:0] mode,
    input wire [31:0] param1, param2, param3, param4,
    input wire [1:0] bank,
    input wire cfg_we,
    input wire [13:0] cfg_addr,
    input wire [7:0] cfg_byte,
    input wire [23:0] src_rgb, src_center,
    input wire [1:0] src_marks,
    input wire src_valid,
    output wire src_ready,
    output reg [23:0] dst_rgb,
    output reg [1:0] dst_marks,
    output wire dst_valid,
    input wire dst_ready
);
    reg [3:0] valid;
    wire step = !valid[3] || dst_ready;
    assign src_ready = step;
    assign dst_valid = valid[3];

    reg [14:0] red_luma;
    reg [15:0] green_luma;
    reg [12:0] blue_luma;
    wire [15:0] luma_sum = red_luma + green_luma + blue_luma + 16'd128;
    reg [7:0] luma1, luma2;
    reg [23:0] rgb0, rgb1, rgb2;
    reg [23:0] center0, center1, center2;
    reg [1:0] marks0, marks1, marks2;
    wire [23:0] lut_rgb, matrix_rgb;

    function [23:0] neon;
        input [7:0] value;
        reg [7:0] ramp;
        begin
            ramp = {value[5:0], value[5:4]};
            case (value[7:6])
                2'd0: neon = {16'b0, ramp};
                2'd1: neon = {ramp, 8'd0, 8'd255};
                2'd2: neon = {8'd255, ramp, ~ramp};
                2'd3: neon = 24'hffff00;
            endcase
        end
    endfunction

    genvar channel;
    generate for (channel = 0; channel < 3; channel = channel + 1) begin : rgb_channel
        localparam BITS = 16 - 8 * channel;
        wire [31:0] coefficients = channel == 0 ? param1 : channel == 1 ? param2 : param3;
        wire signed [18:0] bias = $signed(param4[9*channel +: 9]);
        reg signed [18:0] product_r, product_g, product_b;
        reg signed [19:0] dot;
        reg signed [11:0] rounded;
        always @(posedge clk) if (step) begin
            product_r <= $signed({1'b0, src_rgb[23:16]}) * $signed(coefficients[9:0]);
            product_g <= $signed({1'b0, src_rgb[15:8]}) * $signed(coefficients[19:10]);
            product_b <= $signed({1'b0, src_rgb[7:0]}) * $signed(coefficients[29:20]);
            dot <= product_r + product_g + product_b + 20'sd128;
            rounded <= $signed(dot[19:8]) + bias;
        end
        assign matrix_rgb[BITS +: 8] = rounded[11] ? 8'd0 : rounded > 255 ? 8'd255 : rounded[7:0];

        // Each channel has one read port and a write port for all four pass banks.
        (* ram_style = "block" *) reg [7:0] lut [0:1023];
        reg [7:0] looked_up;
        wire [7:0] lut_index = mode == 7 ? luma1 : rgb1[BITS +: 8];
        always @(posedge clk) begin
            if (cfg_we && cfg_addr[11:8] == LUT_BASE + channel)
                lut[{cfg_addr[13:12], cfg_addr[7:0]}] <= cfg_byte;
            if (step && valid[1])
                looked_up <= lut[{bank, lut_index}];
        end
        assign lut_rgb[BITS +: 8] = looked_up;
    end endgenerate

    wire [23:0] dark_center = {2'b0, center2[23:18], 2'b0, center2[15:10], 2'b0, center2[7:2]};
    always @(posedge clk) begin
        if (!run) begin
            valid <= 0;
        end else if (step) begin
            valid <= {valid[2:0], src_valid};
            red_luma <= 15'd77 * src_rgb[23:16];
            green_luma <= 16'd150 * src_rgb[15:8];
            blue_luma <= 13'd29 * src_rgb[7:0];
            luma1 <= luma_sum[15:8];
            luma2 <= luma1;
            {rgb0, center0, marks0} <= {src_rgb, src_center, src_marks};
            {rgb1, center1, marks1} <= {rgb0, center0, marks0};
            {rgb2, center2, marks2} <= {rgb1, center1, marks1};
            dst_marks <= marks2;
            case (mode)
                1, 7: dst_rgb <= lut_rgb;
                2: dst_rgb <= {3{luma2}};
                3: dst_rgb <= luma2 >= param1[7:0] ? 24'hffffff : 24'd0;
                4: dst_rgb <= neon(luma2);
                5: dst_rgb <= matrix_rgb;
                6: dst_rgb <= COMIC && rgb2[23:16] >= param1[7:0] ? dark_center : center2;
                default: dst_rgb <= rgb2;
            endcase
        end
    end
endmodule
