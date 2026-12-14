module vf_effects_graph #(
    parameter WIDTH = 1280,
    parameter HEIGHT = 720
) (
    input  wire        aclk,
    input  wire        aresetn,
    input  wire [31:0] control,
    input  wire [31:0] config_data,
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
    // A slot owns two consecutive banks. The PS loads an inactive slot while
    // the current graph runs, then selects a bank before arming the pass DMA.
    reg write_high;
    wire write_word = aresetn && control[30] && !write_high;
    wire [1:0] bank = control[17:16];
    wire [13:0] addr = control[13:0];
    wire run = aresetn && !control[31];
    reg [31:0] registers [0:127];
    always @(posedge aclk) begin
        if (!aresetn)
            write_high <= 0;
        else
            write_high <= control[30];
        if (write_word && addr[11:5] == 0)
            registers[{addr[13:12], addr[4:0]}] <= config_data;
    end

    wire [23:0] rgb [0:5];
    wire [23:0] center [0:5];
    wire [1:0] marks [0:5];
    wire [5:0] valid, ready;
    wire [31:0] spatial_reg = registers[{bank, 5'h1b}];
    vf_graph_spatial #(.WIDTH(WIDTH)) spatial (
        .clk(aclk), .run(run), .control(spatial_reg[16:0]),
        .src_rgb(s_axis_tdata[23:0]), .src_marks({s_axis_tuser, s_axis_tlast}),
        .src_valid(s_axis_tvalid), .src_ready(s_axis_tready),
        .dst_rgb(rgb[0]), .dst_marks(marks[0]),
        .dst_valid(valid[0]), .dst_ready(ready[0])
    );
    assign center[0] = 0;
    assign center[1] = 0;
    assign center[3] = 0;
    assign center[5] = 0;

    genvar stage;
    generate for (stage = 0; stage < 3; stage = stage + 1) begin : pixel
        localparam [4:0] BASE = stage * 8;
        localparam [4:0] P1 = BASE + 1, P2 = BASE + 2, P3 = BASE + 3, P4 = BASE + 4;
        wire [31:0] mode_reg = registers[{bank, BASE}];
        vf_graph_pixel #(.LUT_BASE(1 + 3*stage), .COMIC(stage == 2)) operator (
            .clk(aclk), .run(run), .mode(mode_reg[3:0]),
            .param1(registers[{bank, P1}]), .param2(registers[{bank, P2}]),
            .param3(registers[{bank, P3}]), .param4(registers[{bank, P4}]),
            .bank(bank), .cfg_we(write_word), .cfg_addr(addr), .cfg_byte(config_data[7:0]),
            .src_rgb(rgb[2*stage]), .src_center(center[2*stage]), .src_marks(marks[2*stage]),
            .src_valid(valid[2*stage]), .src_ready(ready[2*stage]),
            .dst_rgb(rgb[2*stage+1]), .dst_marks(marks[2*stage+1]),
            .dst_valid(valid[2*stage+1]), .dst_ready(ready[2*stage+1])
        );
    end endgenerate
    generate for (stage = 0; stage < 2; stage = stage + 1) begin : window
        localparam [4:0] BASE = 5'h18 + stage;
        wire [31:0] window_reg = registers[{bank, BASE}];
        vf_graph_window #(.WIDTH(WIDTH), .HEIGHT(HEIGHT)) operator (
            .clk(aclk), .run(run), .mode(window_reg[3:0]), .amount(window_reg[16:8]),
            .src_rgb(rgb[2*stage+1]), .src_eol(marks[2*stage+1][0]),
            .src_valid(valid[2*stage+1]), .src_ready(ready[2*stage+1]),
            .dst_rgb(rgb[2*stage+2]), .dst_center(center[2*stage+2]), .dst_marks(marks[2*stage+2]),
            .dst_valid(valid[2*stage+2]), .dst_ready(ready[2*stage+2])
        );
    end endgenerate

    wire [31:0] format_reg = registers[{bank, 5'h1a}];
    wire xrgb = format_reg[0];
    wire [23:0] result_rgb = rgb[5];
    wire [15:0] pixel565 = {result_rgb[23:19], result_rgb[15:10], result_rgb[7:3]};
    reg half_full, first_sof, word_valid;
    reg [15:0] first_pixel;
    assign m_axis_tvalid = run && word_valid;
    assign ready[5] = !word_valid || m_axis_tready;
    always @(posedge aclk) begin
        if (!run) begin
            half_full <= 0;
            word_valid <= 0;
        end else if (ready[5]) begin
            word_valid <= valid[5] && (xrgb || half_full);
            if (valid[5]) begin
                if (xrgb) begin
                    m_axis_tdata <= {8'd0, result_rgb};
                    {m_axis_tuser, m_axis_tlast} <= marks[5];
                end else begin
                    half_full <= !half_full;
                    if (half_full) begin
                        m_axis_tdata <= {pixel565, first_pixel};
                        m_axis_tuser <= first_sof;
                        m_axis_tlast <= marks[5][0];
                    end else begin
                        first_pixel <= pixel565;
                        first_sof <= marks[5][1];
                    end
                end
            end
        end
    end
endmodule
