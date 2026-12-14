// Preserve every pixel of admitted 720p60 frames, converting RBG to XRGB.
module vf_capture (
    input  wire        aclk,
    input  wire        aresetn,
    input  wire [31:0] control,
    input  wire        locked,
    input  wire        overflow,
    output wire [31:0] status,
    output wire        hpd,
    input  wire [23:0] s_axis_tdata,
    input  wire        s_axis_tvalid,
    output wire        s_axis_tready,
    input  wire        s_axis_tuser,
    input  wire        s_axis_tlast,
    output reg  [31:0] m_axis_tdata,
    output reg         m_axis_tvalid,
    input  wire        m_axis_tready,
    output reg         m_axis_tuser,
    output reg         m_axis_tlast
);
    // control[0] HPD, [1] capture enable, [2] frame authorization toggle.
    // control[3] selects 5 of 6 frames when set and 1 of 2 otherwise.
    // Program the cadence while capture is disabled.
    localparam WIDTH = 1280;
    localparam HEIGHT = 720;

    (* ASYNC_REG = "TRUE" *) reg [1:0] locked_ff;
    (* ASYNC_REG = "TRUE" *) reg [1:0] overflow_ff;
    always @(posedge aclk) begin
        if (!aresetn) begin
            locked_ff <= 0;
            overflow_ff <= 0;
        end else begin
            locked_ff <= {locked_ff[0], locked};
            overflow_ff <= {overflow_ff[0], overflow};
        end
    end

    reg [10:0] x;
    reg [9:0] y;
    reg [2:0] cadence;
    reg tracking;
    reg capturing;
    reg authorized;
    reg fault;
    reg [23:0] skipped;

    wire enable = control[1] && locked_ff[1];
    wire [10:0] column = s_axis_tuser ? 11'd0 : x;
    wire [9:0] row = s_axis_tuser ? 10'd0 : y;
    wire decimate = cadence == (control[3] ? 3'd5 : 3'd1);
    wire admit = !decimate && control[2] != authorized;
    wire take_pixel = enable && !fault &&
                      (s_axis_tuser ? admit : capturing);
    wire expected_eol = column == WIDTH - 1;
    wire malformed = (tracking && s_axis_tuser) ||
                     (s_axis_tlast != expected_eol);

    assign hpd = control[0] && aresetn;
    assign status = {skipped, 4'b0, capturing, authorized, fault, locked_ff[1]};
    assign s_axis_tready = !take_pixel || !m_axis_tvalid || m_axis_tready;

    always @(posedge aclk) begin
        if (!aresetn || !enable) begin
            x <= 0;
            y <= 0;
            cadence <= 0;
            tracking <= 0;
            capturing <= 0;
            authorized <= control[2];
            fault <= 0;
            skipped <= 0;
            m_axis_tvalid <= 0;
        end else begin
            if (m_axis_tready)
                m_axis_tvalid <= 0;
            if (overflow_ff[1])
                fault <= 1;
            if (s_axis_tvalid && s_axis_tready && !fault &&
                (tracking || s_axis_tuser)) begin
                if (malformed) begin
                    fault <= 1;
                    tracking <= 0;
                    capturing <= 0;
                end else begin
                    if (s_axis_tuser) begin
                        tracking <= 1;
                        capturing <= admit;
                        cadence <= decimate ? 3'd0 : cadence + 1'b1;
                        if (admit)
                            authorized <= control[2];
                        else if (!decimate)
                            skipped <= skipped + 1'b1;
                    end
                    if (take_pixel) begin
                        // dvi2rgb presents 0xRBG.
                        m_axis_tdata <= {8'b0, s_axis_tdata[23:16],
                                         s_axis_tdata[7:0], s_axis_tdata[15:8]};
                        m_axis_tuser <= s_axis_tuser;
                        m_axis_tlast <= s_axis_tlast;
                        m_axis_tvalid <= 1;
                    end
                    x <= expected_eol ? 0 : column + 1'b1;
                    y <= expected_eol ? row + 1'b1 : row;
                    if (expected_eol && row == HEIGHT - 1) begin
                        tracking <= 0;
                        capturing <= 0;
                    end
                end
            end
        end
    end
endmodule
