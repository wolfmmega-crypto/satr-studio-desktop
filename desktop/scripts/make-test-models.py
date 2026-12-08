"""Builds tiny ONNX stand-ins with the same input/output contracts as the production models.

up2x.onnx       [1,3,h,w] float32 -> [1,3,2h,2w]  nearest 2x   (Real-ESRGAN x2plus contract)
up2x_fp16.onnx  same, float16 in/out                           (FP16 export contract)
blend7.onnx     [1,7,h,w] -> img0 * (1 - t) + img1 * t          (RIFE single 7-channel input)
blend3.onnx     img0, img1 [1,3,h,w], timestep [1,1,1,1] -> same (RIFE split inputs)

Usage: python make-test-models.py <output dir>
"""
import sys
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

OPSET = [helper.make_opsetid("", 17)]


def save(model, path):
    # onnxruntime-node 1.31 reads models up to IR version 13
    model.ir_version = 9
    onnx.checker.check_model(model)
    onnx.save(model, path)


def up2x(dtype):
    tp = TensorProto.FLOAT16 if dtype == "fp16" else TensorProto.FLOAT
    scales = numpy_helper.from_array(np.array([1, 1, 2, 2], dtype=np.float32), "scales")
    nodes = []
    src = "input"
    if dtype == "fp16":
        nodes.append(helper.make_node("Cast", ["input"], ["x32"], to=TensorProto.FLOAT))
        src = "x32"
    nodes.append(helper.make_node("Resize", [src, "", "scales"], ["y32" if dtype == "fp16" else "output"], mode="nearest",
                                  nearest_mode="floor", coordinate_transformation_mode="asymmetric"))
    if dtype == "fp16":
        nodes.append(helper.make_node("Cast", ["y32"], ["output"], to=TensorProto.FLOAT16))
    g = helper.make_graph(nodes, f"up2x_{dtype}",
                          [helper.make_tensor_value_info("input", tp, [1, 3, "h", "w"])],
                          [helper.make_tensor_value_info("output", tp, [1, 3, "h2", "w2"])], [scales])
    return helper.make_model(g, opset_imports=OPSET)


def blend(nodes_in, inputs, initializers=()):
    nodes = nodes_in + [
        helper.make_node("Sub", ["b", "a"], ["d"]),
        helper.make_node("Mul", ["d", "t"], ["dt"]),
        helper.make_node("Add", ["a", "dt"], ["output"]),
    ]
    g = helper.make_graph(nodes, "blend", inputs, [helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 3, "h", "w"])], list(initializers))
    return helper.make_model(g, opset_imports=OPSET)


def blend7():
    split = numpy_helper.from_array(np.array([3, 3, 1], dtype=np.int64), "split")
    nodes = [helper.make_node("Split", ["input", "split"], ["a", "b", "t"], axis=1)]
    return blend(nodes, [helper.make_tensor_value_info("input", TensorProto.FLOAT, [1, 7, "h", "w"])], [split])


def blend3():
    nodes = [
        helper.make_node("Identity", ["img0"], ["a"]),
        helper.make_node("Identity", ["img1"], ["b"]),
        helper.make_node("Identity", ["timestep"], ["t"]),
    ]
    inputs = [
        helper.make_tensor_value_info("img0", TensorProto.FLOAT, [1, 3, "h", "w"]),
        helper.make_tensor_value_info("img1", TensorProto.FLOAT, [1, 3, "h", "w"]),
        helper.make_tensor_value_info("timestep", TensorProto.FLOAT, [1, 1, 1, 1]),
    ]
    return blend(nodes, inputs)


if __name__ == "__main__":
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    save(up2x("fp32"), out / "up2x.onnx")
    save(up2x("fp16"), out / "up2x_fp16.onnx")
    save(blend7(), out / "blend7.onnx")
    save(blend3(), out / "blend3.onnx")
    print("ok", sorted(p.name for p in out.glob("*.onnx")))
