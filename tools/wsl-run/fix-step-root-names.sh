#!/bin/bash
set -e
cd ~/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm
python3 - <<'PY'
from pathlib import Path
p=Path('facade/generated/kernel.cpp')
s=p.read_text()
start=s.index('        StepNamedData result;\n', s.index('StepNamedData OcctKernel::importStepNamed'))
end=s.index('\n        BRep_Builder builder;', start)
replacement='''        StepNamedData result;
        result.rootNames.resize(shapeCount);
        bool namesAligned = rootCount == shapeCount;
        for (int i = 1; i <= rootCount && namesAligned; ++i) {
            auto definition = occ::down_cast<StepBasic_ProductDefinition>(reader.RootForTransfer(i));
            if (definition.IsNull()) { namesAligned = false; break; }
            auto formation = definition->Formation();
            if (formation.IsNull()) { namesAligned = false; break; }
            auto product = formation->OfProduct();
            if (product.IsNull()) { namesAligned = false; break; }
            auto name = product->Name();
            result.rootNames[i - 1] = name.IsNull() ? "" : name->ToCString();
        }
        if (!namesAligned) result.rootNames.assign(shapeCount, "");
'''
p.write_text(s[:start]+replacement+s[end:])
PY
