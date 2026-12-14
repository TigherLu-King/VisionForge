module vf_graph_spatial #(
    parameter WIDTH = 1280
) (
    input wire clk,
    input wire run,
    input wire [16:0] control,
    input wire [23:0] src_rgb,
    input wire [1:0] src_marks,
    input wire src_valid,
    output wire src_ready,
    output wire [23:0] dst_rgb,
    output wire [1:0] dst_marks,
    output wire dst_valid,
    input wire dst_ready
);
    localparam X_BITS = $clog2(WIDTH);
    localparam ROW_DEPTH = 1 << X_BITS;
    wire identity = control[3:0] == 0;
    wire mosaic = control[3:0] == 1;
    wire mirror = control[3:0] == 2;

    reg [X_BITS-1:0] in_x;
    reg [4:0] line_phase;
    wire [4:0] row = src_marks[1] ? 5'd0 : line_phase;
    wire [4:0] col = in_x;
    wire [4:0] x_mask = (5'd1 << control[11:8]) - 1'b1;
    wire [4:0] y_mask = (5'd1 << control[15:12]) - 1'b1;
    wire block_start = (col & x_mask) == 0;
    wire block_top = (row & y_mask) == 0;

    // Mirror fills one row while reading the preceding row backward. The
    // same BRAM stores top-left block samples when mosaic is selected.
    reg [1:0] full, first_row;
    reg write_bank, read_bank;
    reg [X_BITS-1:0] reverse_x;
    reg valid0, valid1;
    wire step1 = !valid1 || dst_ready;
    wire step0 = !valid0 || step1;
    assign src_ready = run && (identity ? dst_ready : mirror ? !full[write_bank] : step0);
    wire accept = src_valid && src_ready && !identity;
    wire read_mirror = run && mirror && full[read_bank] && step0;
    wire read_mosaic = accept && mosaic && block_start && !block_top;
    wire write_row = accept && (mirror || (mosaic && block_start && block_top));
    wire [X_BITS:0] mosaic_address = {1'b0, in_x} >> 1;
    wire [X_BITS:0] write_address = mirror ? {write_bank, in_x} : mosaic_address;
    wire [X_BITS:0] read_address = mirror ? {read_bank, reverse_x} : mosaic_address;
    (* ram_style = "block" *) reg [23:0] line_store [0:2*ROW_DEPTH-1];
    reg [23:0] line_pixel;
    always @(posedge clk) begin
        if (write_row)
            line_store[write_address] <= src_rgb;
        if (read_mirror || read_mosaic)
            line_pixel <= line_store[read_address];
    end

    reg [23:0] rgb0, rgb1, repeated;
    reg [1:0] marks0, marks1;
    reg top0, start0, dark0;
    reg [15:0] red0, green0, blue0;
    wire [23:0] tile = start0 ? (top0 ? rgb0 : line_pixel) : repeated;
    assign dst_rgb = identity ? src_rgb : rgb1;
    assign dst_marks = identity ? src_marks : marks1;
    assign dst_valid = run && (identity ? src_valid : valid1);

    always @(posedge clk) begin
        if (!run) begin
            in_x <= 0;
            line_phase <= 0;
            full <= 0;
            write_bank <= 0;
            read_bank <= 0;
            reverse_x <= WIDTH - 1;
            valid0 <= 0;
            valid1 <= 0;
        end else begin
            if (accept) begin
                in_x <= src_marks[0] ? 0 : in_x + 1'b1;
                line_phase <= src_marks[0] ? row + 1'b1 : row;
                if (mirror) begin
                    if (in_x == 0)
                        first_row[write_bank] <= src_marks[1];
                    if (src_marks[0]) begin
                        full[write_bank] <= 1;
                        write_bank <= !write_bank;
                    end
                end
            end
            if (read_mirror) begin
                if (reverse_x == 0) begin
                    full[read_bank] <= 0;
                    read_bank <= !read_bank;
                    reverse_x <= WIDTH - 1;
                end else begin
                    reverse_x <= reverse_x - 1'b1;
                end
            end
            if (step0) begin
                valid0 <= mirror ? read_mirror : accept;
                marks0 <= mirror ? {first_row[read_bank] && reverse_x == WIDTH - 1, reverse_x == 0} :
                                    src_marks;
                rgb0 <= src_rgb;
                {top0, start0, dark0} <= {block_top, block_start, row[0]};
                red0 <= src_rgb[23:16] * control[16:8] + 16'd128;
                green0 <= src_rgb[15:8] * control[16:8] + 16'd128;
                blue0 <= src_rgb[7:0] * control[16:8] + 16'd128;
            end
            if (step1) begin
                valid1 <= valid0;
                marks1 <= marks0;
                rgb1 <= mirror ? line_pixel : mosaic ? tile :
                        dark0 ? {red0[15:8], green0[15:8], blue0[15:8]} : rgb0;
                if (valid0 && mosaic && start0)
                    repeated <= tile;
            end
        end
    end
endmodule
