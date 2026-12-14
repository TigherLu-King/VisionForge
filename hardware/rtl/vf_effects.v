module vf_effects #(
    parameter WIDTH = 1280,
    parameter HEIGHT = 720
) (
    input  wire        aclk,
    input  wire        aresetn,
    input  wire [31:0] control,
    input  wire [31:0] s_axis_tdata,
    input  wire        s_axis_tvalid,
    output wire        s_axis_tready,
    input  wire        s_axis_tuser,
    input  wire        s_axis_tlast,
    output reg  [31:0] m_axis_tdata,
    output wire        m_axis_tvalid,
    input  wire        m_axis_tready,
    output reg         m_axis_tuser,
    output reg         m_axis_tlast
);
    localparam X_BITS = $clog2(WIDTH);
    reg [X_BITS-1:0] x;
    reg [$clog2(HEIGHT+2)-1:0] y;
    // {palette, Sobel, grayscale, threshold}
    reg [10:0] settings;
    wire synthetic = y >= HEIGHT;
    wire run = aresetn && !control[31];

    // Every stage advances together. Holding the output also holds the
    // coordinates, BRAM ports and horizontal window taps.
    reg [7:0] valid;
    reg word_valid;
    wire advance = !word_valid || m_axis_tready;
    wire fetch = synthetic || s_axis_tvalid;
    assign s_axis_tready = run && advance && !synthetic;
    assign m_axis_tvalid = run && word_valid;
    wire [10:0] next_settings = !synthetic && s_axis_tuser ?
                                 {control[2:0], control[15:8]} : settings;
    wire [23:0] input_rgb = synthetic ? 24'd0 : s_axis_tdata[23:0];

    // x=1 produces column 0. x=0 of the following row emits the right
    // border. The synthetic row supplies the bottom border at full size.
    wire [3:0] input_flags = {
        (y == 1 && x != 0) || y >= 2,
        x <= 1 || y == 1 || y >= HEIGHT,
        y == 1 && x == 1,
        x == 0
    };

    always @(posedge aclk) begin
        if (!run) begin
            x <= 0;
            y <= 0;
            settings <= 0;
        end else if (advance && fetch) begin
            settings <= next_settings;
            if (y == HEIGHT + 1) begin
                x <= 0;
                y <= 0;
            end else if (synthetic ? x == WIDTH - 1 : s_axis_tlast) begin
                x <= 0;
                y <= y + 1'b1;
            end else begin
                x <= x + 1'b1;
            end
        end
    end

    function [9:0] sum121;
        input [7:0] a, b, c;
        begin
            sum121 = {2'b0, a} + {1'b0, b, 1'b0} + {2'b0, c};
        end
    endfunction

    // Four control points: black, blue, magenta, yellow.
    function [23:0] palette;
        input [7:0] value;
        reg [7:0] ramp;
        begin
            ramp = {value[5:0], value[5:4]};
            case (value[7:6])
                2'd0: palette = {16'b0, ramp};
                2'd1: palette = {ramp, 8'd0, 8'd255};
                2'd2: palette = {8'd255, ramp, ~ramp};
                2'd3: palette = 24'hffff00;
            endcase
        end
    endfunction

    // Stages 0-2: luminance products, sum, and line RAM reads.
    reg [14:0] red_product;
    reg [15:0] green_product;
    reg [12:0] blue_product;
    wire [15:0] luma_sum = red_product + green_product + blue_product + 16'd128;
    reg [X_BITS-1:0] product_x, luma_x, sample_x;
    reg [23:0] product_rgb, luma_rgb, sample_rgb;
    reg [7:0] luma, sample_luma;
    reg [10:0] product_settings, luma_settings, sample_settings;
    reg [3:0] product_flags, luma_flags, sample_flags;

    (* ram_style = "block" *) reg [31:0] previous [0:WIDTH-1];
    (* ram_style = "block" *) reg [7:0] older [0:WIDTH-1];
    reg [31:0] previous_sample;
    reg [7:0] older_sample;

    always @(posedge aclk) begin
        if (run && advance && valid[1]) begin
            previous_sample <= previous[luma_x];
            older_sample <= older[luma_x];
        end
        if (run && advance && valid[2]) begin
            previous[sample_x] <= {sample_luma, sample_rgb};
            older[sample_x] <= previous_sample[31:24];
        end
    end

    // Stage 3: advance the horizontal taps and compute Sobel side sums.
    reg [7:0] top_a, top_b, mid_a, mid_b, bot_a, bot_b;
    reg [23:0] middle_rgb;
    reg [9:0] left_sum, right_sum, top_sum, bottom_sum;
    reg [31:0] sum_center, diff_center, abs_center, edge_center;
    reg [10:0] sum_settings, diff_settings, abs_settings, edge_settings;
    // {border, SOF, EOL}
    reg [2:0] sum_flags, diff_flags, abs_flags;
    reg [1:0] edge_flags, output_flags;

    reg signed [10:0] dx, dy;
    reg [10:0] abs_x, abs_y;
    wire [11:0] magnitude = {1'b0, abs_x} + {1'b0, abs_y};
    reg [7:0] edge_luma;
    reg [15:0] pixel565;
    wire [7:0] shade = edge_settings[9] ? edge_luma : edge_center[31:24];
    wire [23:0] filtered = (edge_settings[9] || edge_settings[8]) ?
                           {3{shade}} : edge_center[23:0];
    wire [23:0] color = edge_settings[10] ? palette(shade) : filtered;

    always @(posedge aclk) begin
        if (!run) begin
            valid <= 0;
        end else if (advance) begin
            valid <= {valid[6:3], valid[2] && sample_flags[3], valid[1:0], fetch};

            red_product <= 15'd77 * input_rgb[23:16];
            green_product <= 16'd150 * input_rgb[15:8];
            blue_product <= 13'd29 * input_rgb[7:0];
            {product_x, product_rgb, product_settings, product_flags} <=
                {x, input_rgb, next_settings, input_flags};

            luma <= luma_sum[15:8];
            {luma_x, luma_rgb, luma_settings, luma_flags} <=
                {product_x, product_rgb, product_settings, product_flags};

            {sample_x, sample_rgb, sample_settings, sample_flags, sample_luma} <=
                {luma_x, luma_rgb, luma_settings, luma_flags, luma};

            if (valid[2]) begin
                top_a <= top_b;
                top_b <= older_sample;
                mid_a <= mid_b;
                mid_b <= previous_sample[31:24];
                bot_a <= bot_b;
                bot_b <= sample_luma;
                middle_rgb <= previous_sample[23:0];
            end
            sum_center <= {mid_b, middle_rgb};
            sum_settings <= sample_settings;
            sum_flags <= sample_flags[2:0];
            left_sum <= sum121(top_a, mid_a, bot_a);
            right_sum <= sum121(older_sample, previous_sample[31:24], sample_luma);
            top_sum <= sum121(top_a, top_b, older_sample);
            bottom_sum <= sum121(bot_a, bot_b, sample_luma);

            // Stages 4-7: gradient, magnitude, threshold, and RGB565.
            dx <= $signed({1'b0, right_sum}) - $signed({1'b0, left_sum});
            dy <= $signed({1'b0, bottom_sum}) - $signed({1'b0, top_sum});
            {diff_center, diff_settings, diff_flags} <= {sum_center, sum_settings, sum_flags};

            abs_x <= dx[10] ? -dx : dx;
            abs_y <= dy[10] ? -dy : dy;
            {abs_center, abs_settings, abs_flags} <= {diff_center, diff_settings, diff_flags};

            if (abs_flags[2] || magnitude < {4'b0, abs_settings[7:0]})
                edge_luma <= 0;
            else
                edge_luma <= magnitude > 255 ? 8'd255 : magnitude[7:0];
            {edge_center, edge_settings, edge_flags} <= {abs_center, abs_settings, abs_flags[1:0]};

            pixel565 <= {color[23:19], color[15:10], color[7:3]};
            output_flags <= edge_flags;
        end
    end

    // The VDMA stream remains 32-bit. Each beat carries two RGB565 pixels
    // in DDR byte order, with the first pixel in the low half of the word.
    reg half_full;
    reg [15:0] first_pixel;
    reg first_sof;
    always @(posedge aclk) begin
        if (!run) begin
            word_valid <= 0;
            half_full <= 0;
        end else if (advance) begin
            word_valid <= valid[7] && half_full;
            if (valid[7]) begin
                half_full <= !half_full;
                if (half_full) begin
                    m_axis_tdata <= {pixel565, first_pixel};
                    m_axis_tuser <= first_sof;
                    m_axis_tlast <= output_flags[0];
                end else begin
                    first_pixel <= pixel565;
                    first_sof <= output_flags[1];
                end
            end
        end
    end
endmodule
